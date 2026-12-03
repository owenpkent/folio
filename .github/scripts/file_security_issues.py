"""File GitHub issues for new high or critical findings from the security workflow.

Reads every report the scan job uploads (SARIF from gitleaks, semgrep and
zizmor; JSON from npm audit, cargo audit and pip-audit) and keeps the findings
worth an issue:

- a SARIF result gets one issue per rule and location;
- dependency advisories get one issue per package, listing every advisory
  against it, deduplicated by advisory id. One old transitive package can carry
  a dozen advisories, and a dozen issues for one upgrade is noise.

Issues are matched by title under the `security-finding` label, in any state,
so a closed one is not filed a second time. What a closed issue means depends
on the finding:

- a SARIF result whose issue was closed as "not planned" (or as a duplicate)
  is triaged, a false positive or an accepted risk, and stays closed. Closed
  any other way ("completed") it claimed a fix, so if the scan reports the
  result again the issue is reopened with a comment;
- a package's issue stays closed, however it was closed, until a new advisory
  appears for that package. Then it is reopened and the new ids are added as
  a comment.

Which ids were filed is read from machine-readable markers in the workflow's
own issue bodies and comments, never from what people write.

The scan job's reports are required: a missing MANIFEST, a report it lists
that is absent, or a required report it does not list is an error rather
than "nothing found". Required are the --require names and every name on the
scan's own REQUIRED list, which the sanitizer writes beside the MANIFEST: the
scanners that applied to that run, whether or not their reports made it. So
when one scanner failed, the findings of the others are still filed, and the
gap is reported. Only the files the MANIFEST lists are read from the
reports folder; --extra folders (Scorecard, passed only when its download
verified) are read for SARIF.

    python file_security_issues.py REPORTS_DIR [--require NAME ...] [--extra DIR ...]
    python file_security_issues.py REPORTS_DIR ... --dry-run   # prints instead of filing

Exits non-zero if any report could not be read or any issue could not be filed,
so a broken reporter never passes as "nothing found".
"""

from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
from pathlib import Path

LABELS = {
    "security-finding": ("b60205", "Found by the security workflow"),
    "automated": ("ededed", "Opened by a workflow"),
}
SARIF_MIN_SEVERITY = 7.0
NPM_SEVERITIES = {"high", "critical"}
FOOTER = "\n\n---\n_Auto-filed by the security workflow._"
# Records of which advisory ids were filed, written into the workflow's own
# issue bodies and comments. Only text authored by these logins is trusted.
MARKER_TAG = "security-workflow advisory-ids:"
MARKER_RE = re.compile(r"<!-- security-workflow advisory-ids: ([^<>]*?) -->")
BOT_LOGINS = {"github-actions", "github-actions[bot]", "app/github-actions"}
ISSUE_FIELDS = "number,title,state,stateReason,author,body,comments"
COMMENTS_PAGE = 100  # comments per issue that `gh issue list` returns
# How a closed issue was closed. These reasons are a person's triage (a false
# positive, an accepted risk) and keep a SARIF finding's issue closed; any
# other reason, "completed" included, claims a fix.
TRIAGED_REASONS = {"NOT_PLANNED", "DUPLICATE"}
REOPEN_NOTE = (
    "The scan reports this finding again, so the issue was reopened: either it "
    "was not fixed, or a new one sits at the same file and line.\n\n"
    "If it is a false positive or an accepted risk, close the issue as "
    "**not planned** and it will stay closed."
)


class Finding:
    """One issue's worth. `ids` holds advisory ids, empty for SARIF results."""

    def __init__(self, title: str, body: str, ids: "dict[str, str] | None" = None) -> None:
        self.title = title
        self.body = body
        self.ids = ids or {}  # advisory id -> one-line description


class Advisory:
    def __init__(self, tool: str, package: str, advisory_id: str, line: str) -> None:
        self.tool = tool
        self.package = package
        self.id = advisory_id
        self.line = line


def sarif_findings(path: Path) -> "list[Finding]":
    data = json.loads(path.read_text(encoding="utf-8"))
    tool = path.stem
    found = []
    for run in data.get("runs", []):
        driver = (run.get("tool") or {}).get("driver") or {}
        rules = {r.get("id"): r for r in (driver.get("rules") or [])}
        for res in run.get("results", []):
            # The sanitizer already leaves out results suppressed in source;
            # this covers SARIF that did not pass through it (Scorecard's).
            marks = res.get("suppressions")
            if marks and all((m or {}).get("status", "accepted") == "accepted" for m in marks):
                continue
            rule_id = res.get("ruleId", "?")
            rule = rules.get(rule_id) or {}
            props = rule.get("properties") or {}
            severity = float(props.get("security-severity") or 0)
            # Semgrep puts the level on the rule, not on each result, so the
            # rule's default stands in for a result that has none. Only when
            # the rule gives no security-severity, though: Scorecard marks
            # every rule "error" and grades them by security-severity instead.
            level = res.get("level")
            if not level and "security-severity" not in props:
                level = (rule.get("defaultConfiguration") or {}).get("level")
            level = (level or "warning").lower()
            # Gitleaks gives no severity, and any detected secret is worth an issue.
            if tool != "gitleaks" and level != "error" and severity < SARIF_MIN_SEVERITY:
                continue
            where = ""
            locs = res.get("locations") or []
            if locs:
                phys = locs[0].get("physicalLocation") or {}
                uri = (phys.get("artifactLocation") or {}).get("uri", "")
                line = (phys.get("region") or {}).get("startLine", "?")
                where = f"{uri}:{line}"
            # The message only, never a snippet: the scan job strips snippets
            # before upload, and this must not reintroduce a matched secret.
            msg = (res.get("message") or {}).get("text", "")
            found.append(
                Finding(
                    f"[security] {tool}/{rule_id} - {where}",
                    f"**Tool:** `{tool}`\n**Rule:** `{rule_id}`\n**Location:** `{where}`\n\n{msg}",
                )
            )
    return found


def npm_advisories(path: Path) -> "list[Advisory]":
    data = json.loads(path.read_text(encoding="utf-8"))
    if "vulnerabilities" not in data:
        raise ValueError(f"npm audit reported no results: {data.get('error')}")
    found = []
    for name, vuln in data["vulnerabilities"].items():
        # `via` holds advisory objects for the package that is itself
        # vulnerable, and bare package names for ones that only depend on it.
        # Taking only the objects files each advisory against its own package.
        for via in vuln.get("via") or []:
            if not isinstance(via, dict):
                continue
            severity = (via.get("severity") or "").lower()
            if severity not in NPM_SEVERITIES:
                continue
            url = via.get("url") or ""
            advisory_id = url.rsplit("/", 1)[-1] if url else str(via.get("source", "?"))
            line = f"{severity}: {via.get('title', '')} (`{via.get('range', '?')}`) {url}".strip()
            found.append(Advisory("npm", via.get("name") or name, advisory_id, line))
    return found


def cargo_advisories(path: Path) -> "list[Advisory]":
    data = json.loads(path.read_text(encoding="utf-8"))
    if "vulnerabilities" not in data:
        raise ValueError("cargo audit JSON has no vulnerabilities section")
    found = []
    # RustSec advisories carry no severity label, so every vulnerability is
    # filed. Unmaintained and yanked notices sit under `warnings` and are not.
    for item in data["vulnerabilities"].get("list") or []:
        adv = item.get("advisory") or {}
        pkg = item.get("package") or {}
        line = f"{adv.get('title', '')} (locked `{pkg.get('version')}`) {adv.get('url') or ''}".strip()
        found.append(Advisory("cargo", pkg.get("name", "?"), adv.get("id", "?"), line))
    return found


def pip_advisories(path: Path) -> "list[Advisory]":
    data = json.loads(path.read_text(encoding="utf-8"))
    found = []
    for dep in data.get("dependencies") or []:
        for vuln in dep.get("vulns") or []:
            line = f"installed `{dep.get('version')}`, fixed in {vuln.get('fix_versions')}"
            found.append(Advisory("pip", dep.get("name", "?"), vuln.get("id", "?"), line))
    return found


ADVISORY_READERS = {
    "npm-audit.json": npm_advisories,
    "cargo-audit.json": cargo_advisories,
    "pip-audit.json": pip_advisories,
}


def by_package(advisories: "list[Advisory]") -> "list[Finding]":
    groups: "dict[tuple[str, str], dict[str, str]]" = {}
    for a in advisories:
        groups.setdefault((a.tool, a.package), {}).setdefault(a.id, a.line)
    found = []
    for (tool, package), ids in sorted(groups.items()):
        lines = "\n".join(f"- {i}: {line}" for i, line in sorted(ids.items()))
        found.append(
            Finding(
                f"[security] {tool}/{package}",
                f"**Tool:** `{tool}`\n**Package:** `{package}`\n\n{lines}",
                ids,
            )
        )
    return found


def listed_reports(reports: Path, required: "list[str]") -> "tuple[list[Path], list[str]]":
    """The reports the scan job's MANIFEST lists, and any errors.

    Only listed files are read: anything else in the folder was not written by
    the sanitizer and is ignored. A missing MANIFEST, a listed file that is
    absent, or a required report the MANIFEST does not list is an error, so an
    empty or partial download never reads as "clean". Required means named by
    the caller or on the scan's REQUIRED list.
    """
    manifest = reports / "MANIFEST"
    if not manifest.is_file():
        return [], [f"{reports}: no MANIFEST, so the scan reports were not downloaded"]
    names = manifest.read_text(encoding="utf-8").split()
    errors = [f"{reports / n}: listed in MANIFEST but missing" for n in names
              if not (reports / n).is_file()]
    # What the scan owed: the sanitizer's own list, on top of the caller's.
    owed = reports / "REQUIRED"
    if owed.is_file():
        required = list(dict.fromkeys([*required, *owed.read_text(encoding="utf-8").split()]))
    else:
        errors.append(f"{reports}: no REQUIRED list, so which scanners applied is unknown")
    errors += [f"{reports / n}: required but not in MANIFEST (its scanner did not succeed)"
               for n in required if n not in names]
    return [reports / n for n in names if (reports / n).is_file()], errors


def collect(reports: Path, required: "list[str] | None" = None,
            extra: "list[Path] | None" = None) -> "tuple[list[Finding], list[str]]":
    """Findings from the MANIFEST-listed reports, plus SARIF in `extra` folders
    (Scorecard, passed only when its download verified)."""
    findings: "list[Finding]" = []
    advisories: "list[Advisory]" = []
    paths, errors = listed_reports(reports, required or [])
    for folder in extra or []:
        paths += sorted(folder.rglob("*.sarif"))
    for path in paths:
        try:
            if path.suffix == ".sarif":
                findings.extend(sarif_findings(path))
            elif path.name in ADVISORY_READERS:
                advisories.extend(ADVISORY_READERS[path.name](path))
        except (ValueError, OSError, AttributeError, TypeError, KeyError) as error:
            # A report of the wrong shape (a list where an object belongs, a
            # null run) is one unreadable report, not a reason to file nothing
            # from the others.
            errors.append(f"{path}: {type(error).__name__}: {error}")
    findings.extend(by_package(advisories))
    unique = {f.title: f for f in findings}
    return list(unique.values()), errors


def marker(ids: "set[str] | dict[str, str]") -> str:
    return f"\n\n<!-- {MARKER_TAG} {' '.join(sorted(ids))} -->"


def recorded_ids(issue: dict) -> "set[str]":
    """Advisory ids this workflow has already recorded on an issue.

    Read only from the machine-readable markers in text the workflow itself
    wrote (the issue body when the workflow opened it, and its own comments),
    so a person mentioning an advisory id in discussion never counts as filed.
    """
    texts = []
    if ((issue.get("author") or {}).get("login") or "") in BOT_LOGINS:
        texts.append(issue.get("body") or "")
    for comment in issue.get("comments") or []:
        if ((comment.get("author") or {}).get("login") or "") in BOT_LOGINS:
            texts.append(comment.get("body") or "")
    ids: "set[str]" = set()
    for text in texts:
        for match in MARKER_RE.finditer(text):
            ids.update(match.group(1).split())
    return ids


def gh(*args: str) -> str:
    return subprocess.run(["gh", *args], capture_output=True, text=True, check=True).stdout


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("reports", type=Path, help="the downloaded security-reports folder")
    parser.add_argument("--require", action="append", default=[], metavar="NAME",
                        help="a report the MANIFEST must list")
    parser.add_argument("--extra", action="append", default=[], type=Path, metavar="DIR",
                        help="another folder of SARIF to read, such as Scorecard's")
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args()

    findings, errors = collect(args.reports, args.require, args.extra)
    for error in errors:
        print(f"::error::could not read report {error}")

    if args.dry_run:
        for f in findings:
            extra = f" ({len(f.ids)} advisories)" if f.ids else ""
            print(f"would file: {f.title}{extra}")
        print(f"{len(findings)} finding(s), {len(errors)} unreadable report(s).")
        return 1 if errors else 0

    for name, (color, description) in LABELS.items():
        # --force makes this idempotent: it creates the label or updates it.
        gh("label", "create", name, "--color", color, "--description", description, "--force")
    # All states, so a finding closed as triaged is not filed again every night.
    listing = gh("issue", "list", "--state", "all", "--label", "security-finding",
                 "--json", ISSUE_FIELDS, "-L", "2000")
    # Several issues can share a title. An open one wins, then the newest,
    # which gh lists first.
    issues: "dict[str, dict]" = {}
    for i in json.loads(listing or "[]"):
        current = issues.get(i["title"])
        if current is None or (current.get("state") != "OPEN" and i.get("state") == "OPEN"):
            issues[i["title"]] = i

    opened = updated = failed = 0
    for f in findings:
        issue = issues.get(f.title)
        try:
            if issue is None:
                body = f.body + FOOTER + (marker(f.ids) if f.ids else "")
                gh("issue", "create", "--title", f.title, "--body", body,
                   "--label", ",".join(LABELS))
                opened += 1
                continue
            number = str(issue["number"])
            closed = issue.get("state") == "CLOSED"
            if not f.ids:
                # A SARIF title is only tool, rule, file and line, so a closed
                # issue cannot tell this finding from the one it was closed
                # for. Closed as fixed and reported again means it is not
                # fixed, or a new one sits in the same place: reopen. Closed
                # as triaged stays closed.
                reason = (issue.get("stateReason") or "").upper()
                if closed and reason not in TRIAGED_REASONS:
                    gh("issue", "reopen", number, "--comment", REOPEN_NOTE + FOOTER)
                    updated += 1
                continue
            # The listing holds only an issue's first 100 comments. On a full
            # page the markers of later comments are out of sight, and their
            # ids would be added again every night: `issue view` reads them all.
            if len(issue.get("comments") or []) >= COMMENTS_PAGE:
                issue = json.loads(gh("issue", "view", number, "--json", ISSUE_FIELDS))
            known = recorded_ids(issue)
            new = {i: line for i, line in f.ids.items() if i not in known}
            if not new:
                continue
            # Reopen first, then record the ids. If recording fails, the next
            # run still sees the ids as new and retries; if the reopen fails,
            # nothing is recorded, so the retry reopens again.
            if closed:
                gh("issue", "reopen", number)
            lines = "\n".join(f"- {i}: {line}" for i, line in sorted(new.items()))
            gh("issue", "comment", number, "--body",
               f"New advisories:\n\n{lines}{FOOTER}{marker(new)}")
            updated += 1
        except subprocess.CalledProcessError as error:
            print(f"::error::gh failed for {f.title}: {error.stderr.strip()}")
            failed += 1
    print(f"Opened {opened}, updated {updated}, {failed} failed; "
          f"{len(errors)} unreadable report(s).")
    return 1 if failed or errors else 0


if __name__ == "__main__":
    sys.exit(main())
