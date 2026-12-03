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
flows, fixes) is dropped.

Audit JSON (npm, cargo, pip) holds package names and advisory data, not
scanned content, and is copied unchanged.

Only sanitized output is written to OUT_DIR, together with a MANIFEST listing
every report written. OUT_DIR must be new or empty, so nothing that was there
before (a stray file in a checkout, say) can ride along: the workflow points
it at a fresh folder under the runner's temp directory and uploads that
folder and nothing else. A report that fails to sanitize is never written;
the script then exits non-zero.

Every scanner that applies to the repository is named with --require, and its
report must exist and sanitize, or the script exits non-zero: a scanner that
crashed before writing anything must not read as "no findings". A REPORT that
is not required and does not exist is skipped (its scan does not apply).

    python sanitize_reports.py OUT_DIR [--require NAME ...] REPORT [REPORT ...]
"""

from __future__ import annotations

import argparse
import json
import shutil
import sys
from pathlib import Path
from typing import Any

MAX_MESSAGE = 500
REGION_KEYS = ("startLine", "endLine", "startColumn", "endColumn")


def text_of(node: Any) -> str:
    return node.get("text", "") if isinstance(node, dict) else ""


def static_message(rule: dict, rule_id: str) -> str:
    text = (
        text_of(rule.get("fullDescription"))
        or text_of(rule.get("shortDescription"))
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


def sanitize_sarif(data: Any) -> dict:
    if not isinstance(data, dict) or not isinstance(data.get("runs"), list):
        raise ValueError("not a SARIF log (no runs array)")
    runs = []
    for run in data["runs"]:
        driver = ((run or {}).get("tool") or {}).get("driver") or {}
        rules = [r for r in (driver.get("rules") or []) if isinstance(r, dict)]
        by_id = {r.get("id"): r for r in rules}
        results = []
        for res in run.get("results") or []:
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
    return {"version": data.get("version", "2.1.0"), "runs": runs}


def main(argv: "list[str]") -> int:
    parser = argparse.ArgumentParser(description="Write sanitized copies of scan reports.")
    parser.add_argument("out_dir", type=Path)
    parser.add_argument("reports", nargs="*")
    parser.add_argument("--require", action="append", default=[], metavar="NAME")
    # Intermixed: reports may come after --require options (argparse otherwise
    # rejects them on Python 3.11).
    args = parser.parse_intermixed_args(argv)

    out_dir: Path = args.out_dir
    if out_dir.exists() and any(out_dir.iterdir()):
        print(f"::error::{out_dir} is not empty; sanitized output needs a fresh folder")
        return 2
    out_dir.mkdir(parents=True, exist_ok=True)

    names = list(dict.fromkeys([*args.reports, *args.require]))
    required = set(args.require)
    written: "list[str]" = []
    failed = 0
    for name in names:
        src = Path(name)
        if not src.exists():
            if name in required:
                print(f"::error::{name} is missing: its scanner applies but wrote no report")
                failed += 1
            continue
        dest = out_dir / src.name
        try:
            if src.suffix == ".sarif":
                clean = sanitize_sarif(json.loads(src.read_text(encoding="utf-8")))
                dest.write_text(json.dumps(clean), encoding="utf-8")
                count = sum(len(r["results"]) for r in clean["runs"])
                print(f"{src.name}: {count} result(s) rebuilt from rule metadata")
            else:
                json.loads(src.read_text(encoding="utf-8"))  # must parse to be useful
                shutil.copyfile(src, dest)
                print(f"{src.name}: copied")
            written.append(src.name)
        except (OSError, ValueError, AttributeError, TypeError) as error:
            # Never leave a partial copy behind: it could hold matched text.
            dest.unlink(missing_ok=True)
            print(f"::error::{src.name} could not be sanitized and was not published: {error}")
            failed += 1
    (out_dir / "MANIFEST").write_text("".join(f"{n}\n" for n in written), encoding="utf-8")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
