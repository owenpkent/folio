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

- a SARIF result whose issue was closed as "completed" claimed a fix, so if
  the scan reports the result again the issue is reopened with a comment.
  Closed any other way ("not planned", a duplicate, or with no reason) it is
  triaged, a false positive or an accepted risk, and stays closed. This holds
  only for issues whose body carries the REOPEN_TAG marker, which issues are
  filed with since the rule was introduced. Before that, closing a SARIF
  issue in any way triaged it, so an older issue stays closed however it was
  closed: an upgraded workflow must not reopen every false positive someone
  closed with the plain Close button;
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
import urllib.parse
from pathlib import Path
from typing import Any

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
# How a closed issue was closed. Only "completed" claims a fix and lets a SARIF
# finding's issue be reopened; any other reason, or none (issues closed before
# GitHub recorded reasons), is a person's triage and keeps it closed.
FIXED_REASONS = {"COMPLETED"}
# Written into the body of every SARIF issue filed under that rule. An issue
# without it predates the rule, when any close meant triaged, and is never
# reopened, so upgrading the workflow does not reopen old false positives.
REOPEN_TAG = "<!-- security-workflow reopen-if-reported-after-fix -->"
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


def is_suppressed(res: dict) -> bool:
    """Identical to sanitize_reports.is_suppressed (the scripts ship separately,
    so it is copied, not imported; tests check the two agree).

    Every suppression must be an object with kind "inSource" or "external" and
    a status that is accepted or missing. A malformed entry leaves the result a
    finding rather than hiding it.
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


def sarif_findings(path: Path) -> "list[Finding]":
    data = json.loads(path.read_text(encoding="utf-8"))
    tool = path.stem.lower()
    found = []
    for run in data.get("runs", []):
        driver = (run.get("tool") or {}).get("driver") or {}
        rules = {r.get("id"): r for r in (driver.get("rules") or [])}
        for res in run.get("results", []):
            # The sanitizer already leaves out results suppressed in source;
            # this covers SARIF that did not pass through it (Scorecard's).
            if is_suppressed(res):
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


def text_field(value: Any, what: str, default: "str | None" = None) -> str:
    """A non-empty string, or one unreadable report (never a crash in grouping).

    Missing falls back to `default` when there is one. Anything else that is
    not a non-empty string raises ValueError, which collect() attributes to
    the report it came from.
    """
    if value is None and default is not None:
        return default
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"{what} is not a non-empty string: {value!r:.60}")
    return value


GHSA_RE = re.compile(r"GHSA(-[0-9a-z]+)+", re.IGNORECASE)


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
            if not isinstance(url, str):
                raise ValueError(f"advisory url of {name} is not a string")
            # A GHSA id in the URL's last path segment keeps the id markers of
            # already-filed issues stable. Otherwise npm 7+ `source` (a stable,
            # distinct number). With neither, the URL's normalized path plus
            # query (never the host), so `advisory?id=1` and `advisory?id=2`
            # differ. None of these: text_field rejects it.
            parts = urllib.parse.urlsplit(url.strip())
            segments = [x for x in parts.path.split("/") if x]
            if segments and GHSA_RE.fullmatch(segments[-1]):
                advisory_id = segments[-1]
            elif via.get("source") not in (None, ""):
                advisory_id = str(via["source"])
            else:
                advisory_id = "/".join(segments)
                if advisory_id and parts.query:
                    advisory_id += "?" + parts.query
            line = f"{severity}: {via.get('title', '')} (`{via.get('range', '?')}`) {url}".strip()
            package = text_field(via.get("name") or name, "npm package name")
            found.append(Advisory("npm", package, text_field(advisory_id, "npm advisory id"), line))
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
        found.append(Advisory("cargo", text_field(pkg.get("name"), "cargo package name", "?"),
                              text_field(adv.get("id"), "cargo advisory id", "?"), line))
    return found


def pip_advisories(path: Path) -> "list[Advisory]":
    data = json.loads(path.read_text(encoding="utf-8"))
    found = []
    for dep in data.get("dependencies") or []:
        for vuln in dep.get("vulns") or []:
            version = dep.get("version")
            if version is not None and not isinstance(version, str):
                raise ValueError(f"version of {dep.get('name')!r:.60} is not a string")
            line = f"installed `{version}`, fixed in {vuln.get('fix_versions')}"
            found.append(Advisory("pip", text_field(dep.get("name"), "pip package name"),
                                  text_field(vuln.get("id"), "pip advisory id"), line))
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
        paths += sorted(p for p in folder.rglob("*") if p.suffix.lower() == ".sarif")
    for path in paths:
        try:
            # Dispatch case-insensitively, as the sanitizer does. A listed
            # report that matches nothing is an error, never silently skipped.
            if path.suffix.lower() == ".sarif":
                findings.extend(sarif_findings(path))
            elif path.name.lower() in ADVISORY_READERS:
                advisories.extend(ADVISORY_READERS[path.name.lower()](path))
            else:
                raise ValueError("not a recognised report name")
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


def bot_texts(issue: dict) -> "list[str]":
    """The issue body, if the workflow opened the issue, and its own comments."""
    texts = []
    if ((issue.get("author") or {}).get("login") or "") in BOT_LOGINS:
        texts.append(issue.get("body") or "")
    for comment in issue.get("comments") or []:
        if ((comment.get("author") or {}).get("login") or "") in BOT_LOGINS:
            texts.append(comment.get("body") or "")
    return texts


def reopens_after_fix(issue: dict) -> bool:
    """A closed SARIF issue is reopened only if it was closed as fixed and was
    filed under that rule (REOPEN_TAG in the workflow's own text)."""
    reason = (issue.get("stateReason") or "").upper()
    return reason in FIXED_REASONS and any(REOPEN_TAG in t for t in bot_texts(issue))


def recorded_ids(issue: dict) -> "set[str]":
    """Advisory ids this workflow has already recorded on an issue.

    Read only from the machine-readable markers in text the workflow itself
    wrote (the issue body when the workflow opened it, and its own comments),
    so a person mentioning an advisory id in discussion never counts as filed.
    """
    ids: "set[str]" = set()
    for text in bot_texts(issue):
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
    # Every issue with a title is kept in `siblings`: the ids the workflow
    # recorded on a closed one count as filed too.
    issues: "dict[str, dict]" = {}
    siblings: "dict[str, list[dict]]" = {}
    for i in json.loads(listing or "[]"):
        siblings.setdefault(i["title"], []).append(i)
        current = issues.get(i["title"])
        if current is None or (current.get("state") != "OPEN" and i.get("state") == "OPEN"):
            issues[i["title"]] = i

    opened = updated = failed = 0
    for f in findings:
        issue = issues.get(f.title)
        try:
            if issue is None:
                body = f.body + FOOTER + (marker(f.ids) if f.ids else "\n\n" + REOPEN_TAG)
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
                # as triaged, or filed before this rule, stays closed.
                if closed and reopens_after_fix(issue):
                    gh("issue", "reopen", number, "--comment", REOPEN_NOTE + FOOTER)
                    updated += 1
                continue
            # The listing holds only an issue's first 100 comments. On a full
            # page the markers of later comments are out of sight, and their
            # ids would be added again every night: `issue view` reads them all.
            # Done for every issue sharing the title, since ids recorded on a
            # closed sibling are filed already.
            known: "set[str]" = set()
            for sibling in siblings[f.title]:
                if len(sibling.get("comments") or []) >= COMMENTS_PAGE:
                    sibling = json.loads(
                        gh("issue", "view", str(sibling["number"]), "--json", ISSUE_FIELDS))
                known |= recorded_ids(sibling)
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
