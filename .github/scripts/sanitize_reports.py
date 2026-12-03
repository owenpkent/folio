"""Write publishable copies of the scan reports, with no matched text in them.

Gitleaks puts the matched credential in `region.snippet`, Semgrep puts matched
source lines there, and Semgrep interpolates metavariables such as `$VALUE`
into a result's message, whatever the rule's id. Uploaded as an artifact or
posted to a pull request, a real detection would leave a second copy of the
secret behind. So nothing in a result is copied through as-is. Each SARIF
result is rebuilt from:

- its rule id, level and location (file, line and column numbers only), and
- a message taken from the rule's static metadata (the uninterpolated
  description), never from the result.

Rule metadata comes from the scanner's rule set, not from scanned code, and is
kept. Everything else in a run (invocations, fingerprints, properties, code
flows, fixes) is dropped. That includes a run's error notifications, so a
scanner that failed must be caught by its exit status in the workflow: its
report here would read as a clean one.

A result the code itself suppresses (Semgrep's `nosemgrep` comment) is left
out. SARIF keeps such results and only marks them, and the mark would be lost
in the rebuild, turning a triaged match back into a finding.

A report's format is decided from its name, case-insensitively: `.sarif` is
rebuilt, `npm-audit.json`, `cargo-audit.json` and `pip-audit.json` are the
audit reports below, and anything else is an error and is never copied. The
name used throughout (format, output file, MANIFEST, REQUIRED, step outputs) is
the bare name as spelled by the first of --require, --failed, REPORT.

Audit JSON (npm, cargo, pip) holds package names and advisory data, not
scanned content, and is copied unchanged, but only if it has the shape of that
audit's report. An audit that could not reach its registry can still print
valid JSON: npm prints the registry's response, headers and body included,
which is not a report and must not be published as one.

Only sanitized output is written to OUT_DIR, together with a MANIFEST listing
every report written and a REQUIRED list of every report named with
--require, written or not, so a reader of the folder can tell what the run
owed from what it produced. OUT_DIR must be new or empty, so nothing that was there
before (a stray file in a checkout, say) can ride along: the workflow points
it at a fresh folder under the runner's temp directory and uploads that
folder and nothing else. A report that fails to sanitize is never written;
the script then exits non-zero.

Under GitHub Actions each report written is also recorded as a step output
(`gitleaks_sarif=true`), set even when another report failed, so a later step
can depend on its own report alone.

Every scanner that applies to the repository is named with --require, and its
report must exist and sanitize, or the script exits non-zero: a scanner that
crashed before writing anything must not read as "no findings". A REPORT that
is not required and does not exist is skipped (its scan does not apply).

A report named with --failed is one whose scanner step did not succeed. It is
never read or written, whatever is on disk, and the script exits non-zero. A
failed scanner can leave a report that parses and has no results (Semgrep
does when its rulesets do not load), and a scanner that never ran can find a
file of its report's name already in the checkout: published, either would
read as this run's scan.

    python sanitize_reports.py OUT_DIR [--require NAME ...] [--failed NAME ...] REPORT [REPORT ...]
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import sys
from pathlib import Path
from typing import Any

MAX_MESSAGE = 500
REGION_KEYS = ("startLine", "endLine", "startColumn", "endColumn")
# The section each audit's report must have, and its type.
AUDIT_SHAPES = {
    "npm-audit.json": ("vulnerabilities", dict),
    "cargo-audit.json": ("vulnerabilities", dict),
    "pip-audit.json": ("dependencies", list),
}


def text_of(node: Any) -> str:
    return node.get("text", "") if isinstance(node, dict) else ""


def static_message(rule: dict, rule_id: str) -> str:
    # help.text before name: zizmor fills neither description, and its name
    # only repeats the rule id.
    text = (
        text_of(rule.get("fullDescription"))
        or text_of(rule.get("shortDescription"))
        or text_of(rule.get("help"))
        or str(rule.get("name") or "")
        or f"{rule_id} matched"
    )
    return text[:MAX_MESSAGE]


def clean_location(loc: Any) -> "dict | None":
    phys = loc.get("physicalLocation") if isinstance(loc, dict) else None
    if not isinstance(phys, dict):
        return None
    uri = (phys.get("artifactLocation") or {}).get("uri")
    region = phys.get("region") or {}
    clean: dict = {"artifactLocation": {"uri": str(uri)}} if uri else {}
    lines = {k: region[k] for k in REGION_KEYS if isinstance(region.get(k), int)}
    if lines:
        clean["region"] = lines
    return {"physicalLocation": clean} if clean else None


def is_suppressed(res: dict) -> bool:
    """Whether the code suppresses this result (a `nosemgrep` comment, say).

    Every suppression on it must be a well-formed one: an object whose `kind`
    (required by SARIF 2.1.0) is "inSource" or "external", and whose status is
    accepted, which is also what a missing status means. One that is under
    review, was rejected, or is malformed (`{}`, `null`, an unknown kind)
    leaves it a finding. file_security_issues.py carries an identical copy of
    this predicate (the two scripts ship separately); keep them in step.
    """
    marks = res.get("suppressions")
    return (
        isinstance(marks, list)
        and bool(marks)
        and all(
            isinstance(m, dict)
            and m.get("kind") in ("inSource", "external")
            and m.get("status", "accepted") == "accepted"
            for m in marks
        )
    )


def check_audit(name: str, data: Any) -> None:
    name = name.lower()
    shape = AUDIT_SHAPES.get(name)
    if shape is None:
        raise ValueError("not a report format this script recognises")
    key, kind = shape
    if not isinstance(data, dict) or not isinstance(data.get(key), kind):
        raise ValueError(f"not an audit report (no `{key}` section)")
    # Publish only what file_security_issues.py can read: package names,
    # versions and advisory ids must be strings (names and ids non-empty).
    if name == "pip-audit.json":
        for dep in data[key]:
            if not isinstance(dep, dict) or not _nonempty(dep.get("name")):
                raise ValueError("pip report has a dependency without a string name")
            if dep.get("version") is not None and not isinstance(dep["version"], str):
                raise ValueError("pip report has a non-string version")
            vulns = dep.get("vulns") or []
            if not isinstance(vulns, list) or not all(
                isinstance(v, dict) and _nonempty(v.get("id")) for v in vulns
            ):
                raise ValueError("pip report has a vulnerability without a string id")
    elif name == "cargo-audit.json":
        items = data[key].get("list") or []
        if not isinstance(items, list):
            raise ValueError("cargo report `list` is not a list")
        for item in items:
            pkg = item.get("package") if isinstance(item, dict) else None
            adv = item.get("advisory") if isinstance(item, dict) else None
            if not isinstance(pkg, dict) or not isinstance(adv, dict):
                raise ValueError("cargo report has a malformed vulnerability entry")
            for value in (pkg.get("name"), adv.get("id")):
                if value is not None and not _nonempty(value):
                    raise ValueError("cargo report has a non-string name or id")
    else:
        for pkg, vuln in data[key].items():
            via = vuln.get("via") if isinstance(vuln, dict) else None
            if not isinstance(vuln, dict) or not isinstance(via or [], list):
                raise ValueError(f"npm report entry {pkg!r:.60} is malformed")
            for adv in via or []:
                if isinstance(adv, dict) and (
                    not isinstance(adv.get("url") or "", str)
                    or (adv.get("name") is not None and not _nonempty(adv["name"]))
                ):
                    raise ValueError(f"npm report entry {pkg!r:.60} has a non-string name or url")


def _nonempty(value: Any) -> bool:
    return isinstance(value, str) and bool(value.strip())


def sanitize_sarif(data: Any) -> "tuple[dict, int]":
    """The rebuilt log, and how many suppressed results were left out."""
    if not isinstance(data, dict) or not isinstance(data.get("runs"), list):
        raise ValueError("not a SARIF log (no runs array)")
    runs = []
    suppressed = 0
    for run in data["runs"]:
        driver = ((run or {}).get("tool") or {}).get("driver") or {}
        rules = [r for r in (driver.get("rules") or []) if isinstance(r, dict)]
        by_id = {r.get("id"): r for r in rules}
        results = []
        for res in run.get("results") or []:
            if is_suppressed(res):
                suppressed += 1
                continue
            rule_id = str(res.get("ruleId") or "?")
            out = {
                "ruleId": rule_id,
                "message": {"text": static_message(by_id.get(rule_id) or {}, rule_id)},
            }
            if isinstance(res.get("level"), str):
                out["level"] = res["level"]
            locs = [c for c in map(clean_location, res.get("locations") or []) if c]
            if locs:
                out["locations"] = locs
            results.append(out)
        runs.append(
            {
                "tool": {
                    "driver": {
                        k: driver[k]
                        for k in ("name", "version", "semanticVersion", "informationUri")
                        if k in driver
                    }
                    | {"rules": rules}
                },
                "results": results,
            }
        )
    return {"version": data.get("version", "2.1.0"), "runs": runs}, suppressed


def _same_report(a: str, b: str) -> bool:
    """Whether two spellings are one file: the same normalized path, or (both
    existing) the same file by identity, which also covers a case-insensitive
    volume on a platform whose normcase keeps case (macOS)."""
    if os.path.normcase(os.path.abspath(a)) == os.path.normcase(os.path.abspath(b)):
        return True
    try:
        return os.path.exists(a) and os.path.exists(b) and os.path.samefile(a, b)
    except OSError:
        return False


def record_outputs(written: "list[str]") -> None:
    """One step output per report written: gitleaks.sarif -> gitleaks_sarif=true."""
    path = os.environ.get("GITHUB_OUTPUT")
    if not path:
        return
    with open(path, "a", encoding="utf-8") as out:
        for name in written:
            out.write(re.sub(r"[^A-Za-z0-9]", "_", name) + "=true\n")


def main(argv: "list[str]") -> int:
    parser = argparse.ArgumentParser(description="Write sanitized copies of scan reports.")
    parser.add_argument("out_dir", type=Path)
    parser.add_argument("reports", nargs="*")
    parser.add_argument("--require", action="append", default=[], metavar="NAME")
    parser.add_argument("--failed", action="append", default=[], metavar="NAME",
                        help="a report whose scanner step failed: never published")
    # Intermixed: reports may come after --require options (argparse otherwise
    # rejects them on Python 3.11).
    args = parser.parse_intermixed_args(argv)

    out_dir: Path = args.out_dir
    if out_dir.exists() and any(out_dir.iterdir()):
        print(f"::error::{out_dir} is not empty; sanitized output needs a fresh folder")
        return 2

    # One identity per report. Spellings of one file (`./semgrep.sarif`,
    # `SEMGREP.sarif` on a case-folding filesystem) collapse into one entry,
    # judged by `_same_report`. The entry's name is the bare name as spelled by
    # the first of --require, --failed, REPORT (in that order), and that one
    # name drives format detection, the output file, the MANIFEST, REQUIRED and
    # the step outputs. Two different files whose bare names match
    # case-insensitively are not something to guess about: an error.
    entries: "list[tuple[str, str]]" = []  # (spelled path, canonical name)
    for spelled in [*args.require, *args.failed, *args.reports]:
        bare = Path(spelled).name
        for known, name in entries:
            if _same_report(known, spelled):
                break
            if name.casefold() == bare.casefold():
                print(f"::error::two different paths named {bare}: {known} and {spelled}")
                return 2
        else:
            entries.append((spelled, bare))
    sources = {name: spelled for spelled, name in entries}

    def canonical(spelled: str) -> str:
        return next(name for known, name in entries if _same_report(known, spelled))

    out_dir.mkdir(parents=True, exist_ok=True)

    broken = {canonical(n) for n in args.failed}
    # What the run owed: --require and --failed names (a failed scanner applied).
    owed = list(dict.fromkeys(canonical(n) for n in [*args.require, *args.failed]))
    required = set(owed)
    written: "list[str]" = []
    failed = 0
    for name in sources:
        src = Path(sources[name])
        if name in broken:
            print(f"::error::{name} was not published: its scanner did not succeed")
            failed += 1
            continue
        if not src.exists():
            if name in required:
                print(f"::error::{name} is missing: its scanner applies but wrote no report")
                failed += 1
            continue
        dest = out_dir / name
        try:
            if name.lower().endswith(".sarif"):
                clean, suppressed = sanitize_sarif(json.loads(src.read_text(encoding="utf-8")))
                dest.write_text(json.dumps(clean), encoding="utf-8")
                count = sum(len(r["results"]) for r in clean["runs"])
                left_out = f", {suppressed} suppressed in source left out" if suppressed else ""
                print(f"{name}: {count} result(s) rebuilt from rule metadata{left_out}")
            else:
                # Must parse, and be that audit's report and not an error response.
                check_audit(name, json.loads(src.read_text(encoding="utf-8")))
                shutil.copyfile(src, dest)
                print(f"{name}: copied")
            written.append(name)
        except (OSError, ValueError, AttributeError, TypeError) as error:
            # Never leave a partial copy behind: it could hold matched text.
            dest.unlink(missing_ok=True)
            print(f"::error::{name} could not be sanitized and was not published: {error}")
            failed += 1
    (out_dir / "MANIFEST").write_text("".join(f"{n}\n" for n in written), encoding="utf-8")
    # Bare names, like the MANIFEST, also when a path was given.
    (out_dir / "REQUIRED").write_text("".join(f"{n}\n" for n in owed), encoding="utf-8")
    record_outputs(written)
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
