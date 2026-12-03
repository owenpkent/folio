"""Decide how (and whether) the workflow can audit a project's Python dependencies.

Run from the repository root by the pip-audit job's first step. Prints a
summary and, under GitHub Actions, writes step outputs:

    applies  true / false: is there a Python dependency declaration at all
    mode     requirements | project | unsupported | none
    note     a one-line message for the audit step to print (may be empty)

pip-audit reads a pinned requirements file (`-r requirements.txt`) or, with
`.`, the PEP 621 `[project]` table. It does not read Poetry's
`[tool.poetry.dependencies]` / `[tool.poetry.group.*.dependencies]` or PEP 735
`[dependency-groups]`. Those must not read as "no Python dependencies", so:

- requirements.txt present: audited with -r (it keeps priority).
- a `[project]` table with static dependencies: audited with `.`; declared
  groups are not, and the note says so (a warning). Dynamic dependencies
  (or dependencies only under Poetry or dependency-groups, with none in
  [project]) are unsupported, like Poetry alone. A [project] with no
  dependencies anywhere stays `project`: nothing to audit, pip-audit runs clean.
- Poetry or dependency-groups declarations and neither of the above:
  applies=true, mode=unsupported, and the audit step fails with an error that
  asks for a pinned requirements.txt export.
- a pyproject.toml that does not parse: applies=true, mode=project, so a
  broken file cannot switch the audit off (the audit then fails on its own).
- nothing declared: applies=false.
"""

from __future__ import annotations

import os
import sys
import tomllib
from pathlib import Path


def poetry_declares(data: dict) -> bool:
    poetry = (data.get("tool") or {}).get("poetry") or {}
    if not isinstance(poetry, dict):
        return False

    def real(deps: object) -> bool:
        return isinstance(deps, dict) and any(k.lower() != "python" for k in deps)

    # `dev-dependencies` is Poetry's legacy spelling of the dev group.
    if real(poetry.get("dependencies")) or real(poetry.get("dev-dependencies")):
        return True
    groups = poetry.get("group")
    if isinstance(groups, dict):
        return any(isinstance(g, dict) and real(g.get("dependencies")) for g in groups.values())
    return False


def optional_declares(project: dict) -> bool:
    optional = project.get("optional-dependencies")
    return isinstance(optional, dict) and any(
        isinstance(v, list) and v for v in optional.values()
    )


def groups_declare(data: dict) -> bool:
    """PEP 735 groups that declare at least one requirement.

    An `{include-group = "x"}` entry declares something only if group x does.
    """
    groups = data.get("dependency-groups")
    if not isinstance(groups, dict):
        return False

    def declares(name: str, seen: "frozenset[str]") -> bool:
        entries = groups.get(name)
        if not isinstance(entries, list) or name in seen:
            return False
        for entry in entries:
            if isinstance(entry, dict):
                target = entry.get("include-group")
                if isinstance(target, str) and declares(target, seen | {name}):
                    return True
            elif isinstance(entry, str) and entry.strip():
                return True
        return False

    return any(declares(name, frozenset()) for name in groups)


def decide(root: Path) -> "tuple[bool, str, str]":
    """(applies, mode, note) for the project at `root`."""
    if (root / "requirements.txt").is_file():
        return True, "requirements", ""
    pyproject = root / "pyproject.toml"
    if not pyproject.is_file():
        return False, "none", ""
    try:
        data = tomllib.loads(pyproject.read_text(encoding="utf-8"))
    except Exception:
        return True, "project", ""
    project = data.get("project")
    project = project if isinstance(project, dict) else {}
    # Requirements declared where `pip-audit .` does not look. Counted by
    # requirement, not by table: empty groups declare nothing.
    unread = []
    if optional_declares(project):
        unread.append("[project.optional-dependencies]")
    if groups_declare(data):
        unread.append("[dependency-groups]")
    if poetry_declares(data):
        unread.append("[tool.poetry] dependencies")
    what = " and ".join(unread)
    export = ("Commit a pinned requirements.txt export (for example `poetry export` or "
              "`uv export`) so they can be audited.")
    if "project" in data:
        dynamic = project.get("dynamic")
        dynamic = dynamic if isinstance(dynamic, list) else []
        if "dependencies" in dynamic:
            return True, "unsupported", (
                "pyproject.toml [project] does not declare its dependencies statically "
                "(dynamic dependencies), so pip-audit would audit an empty list. " + export
            )
        # pip-audit reads only a non-empty static [project].dependencies.
        if project.get("dependencies"):
            if unread:
                return True, "project", (
                    f"pyproject.toml also declares {what}, which pip-audit does not read; "
                    "only [project].dependencies is audited. " + export
                )
            return True, "project", ""
        if unread:
            return True, "unsupported", (
                f"pyproject.toml declares dependencies only in {what}, with none in "
                "[project].dependencies, so pip-audit would audit an empty list. " + export
            )
        return True, "project", ""
    if unread:
        return True, "unsupported", (
            f"pyproject.toml declares dependencies only in {what}, which pip-audit cannot read. "
            + export
        )
    return False, "none", ""


def main() -> int:
    applies, mode, note = decide(Path("."))
    print(f"applies={str(applies).lower()} mode={mode}")
    if note:
        print(note)
    out = os.environ.get("GITHUB_OUTPUT")
    if out:
        with open(out, "a", encoding="utf-8") as handle:
            handle.write(f"applies={str(applies).lower()}\nmode={mode}\nnote={note}\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
