#!/usr/bin/env bash
# Pre-push secret scan: gitleaks over the commits this push adds to the
# destination. Run by the `gitleaks-pre-push` hook in .pre-commit-config.yaml
# (from the repo root, with gitleaks 8.21.2 on PATH). Catches commits made with
# `git commit --no-verify` before they leave the workstation, the closest free
# analog to GHAS push protection. Every design decision is recorded here, once.
#
# Why not the upstream gitleaks hook: it scans only the staged diff, so it
# would pass a secret sitting in an earlier commit whenever the index is clean.
#
# Range. PRE_COMMIT_FROM_REF..PRE_COMMIT_TO_REF is not used: pre-commit passes
# only the first ref of a push, so a push of two branches would skip the
# second. Instead every commit reachable from HEAD, local branches, tags or
# that first pushed ref (PRE_COMMIT_TO_REF) is scanned, minus what the
# DESTINATION remote's tracking refs already have. That covers an ordinary push
# (and, conservatively, other local branches). It does not cover the second or
# a later ref of one push when its commits are on no local branch or tag, such
# as `git push origin <sha>:a <sha>:b`: pre-commit never shows the hook those
# refs. Only the destination is subtracted, not every remote: commits known to
# a fork are still new to upstream. PRE_COMMIT_REMOTE_NAME names the
# destination; when it is unset (a manual `pre-commit run --hook-stage
# pre-push`), or is not a configured remote (a push straight to a URL or a
# path, which has no tracking refs), nothing is subtracted and the whole
# history is scanned. Only a configured remote's name goes into the options: a
# path can hold spaces, which would split into stray arguments.
#
# Options string. It is built with single spaces and nothing trailing, because
# gitleaks splits --log-opts on spaces and hands an empty piece to git as an
# argument, which git rejects. What gitleaks does when git fails depends on the
# release: 8.21.2 blocks the push without having scanned anything, 8.30.1
# reports "0 commits scanned, no leaks found" and lets it through. So git gets
# the same arguments first, on their own: if it rejects them, the push is
# blocked with git's own error, whatever the gitleaks version. The path
# prefixes are pinned (--src-prefix=a/ --dst-prefix=b/), so a user's
# diff.noprefix or diff.mnemonicPrefix cannot change which path gitleaks sees.
#
# Merge commits. git log shows no patch for a merge commit by default, so a
# secret added while resolving a conflict would be skipped. One scan with
# --diff-merges=first-parent covers every merge, octopus merges included: it
# shows each merge as the diff against its first parent, under the merge
# commit's own id. gitleaks 8.21.2 and 8.30.1 parse that patch correctly (real
# path, right commit), including conflict resolutions, renames and a later
# clean merge on top. --diff-merges=remerge, which shows only what the merge
# commit itself changed, was tried and dropped: gitleaks misparses it. The
# "remerge CONFLICT" line inside a diff header makes it report conflict files
# under a wrong path (b/<path>), and it also got commit attribution and rename
# destinations wrong. Four rounds of workarounds each left an edge, so the hook
# does not use remerge and does not post-process findings. (The combined
# formats are no option either: gitleaks does not parse `diff --cc`.)
#
# Accepted cost. first-parent scans more than remerge, never less. When the
# destination's own branch is merged into a feature branch, the destination's
# changes appear under the merge commit, so a finding already triaged there
# with a commit-specific fingerprint (<commit>:<path>:<rule>:<line>) blocks once
# more, under the merge commit's id. A path-only entry (<path>:<rule>:<line>)
# in .gitleaksignore covers it in every commit.
#
# Ignores. gitleaks applies .gitleaksignore and the config's allowlists itself,
# to the real path of each finding. The hook only prints what is left.
#
# Output. --verbose is not used: with 8.21.2 it prints the source line around
# each match, and when two matches share a line the OTHER match's value is
# printed unredacted next to the redacted one. gitleaks writes a JSON report to
# a temp file instead (that file holds only redacted values, and is deleted on
# exit) and only each finding's fingerprint is printed, JSON-decoded (Go emits
# & for &, and so on), so it is the exact line to put in .gitleaksignore
# for a false positive. gitleaks' own log lines (commit count, "leaks found:
# N") carry no source text.
#
# Exit status. gitleaks 8.21.2 exits 1 both for leaks and for a scan error, and
# writes the findings it has before exiting 1 on an error, so a report cannot
# say whether the scan finished. Leaks therefore get their own code
# (--exit-code 77; gitleaks itself exits 0, 1 for errors, 2 for a panic, and
# never 77). Only 0 is clean, only 77 means findings (printed, push blocked),
# and any other status is a scanner error that blocks whatever the report
# holds. Exit 77 with no readable finding also blocks (an error is never
# treated as "clean").
#
# Entry point (.pre-commit-config.yaml). The entry reads this file into a
# variable with carriage returns stripped (a CRLF checkout of the script, from
# core.autocrlf=true without a .gitattributes rule, otherwise scans 0 commits
# and passes), blocks if the file is missing, unreadable or empty, and then
# runs it with `exec bash -c`. It does not use process substitution, because
# there a failed read leaves bash running an empty script, which exits 0.

set -f

opts="HEAD --branches --tags"
[ -n "$PRE_COMMIT_TO_REF" ] && opts="$opts $PRE_COMMIT_TO_REF"
if [ -n "$PRE_COMMIT_REMOTE_NAME" ] &&
  git config --get "remote.$PRE_COMMIT_REMOTE_NAME.url" >/dev/null; then
  opts="$opts --not --remotes=$PRE_COMMIT_REMOTE_NAME/*"
fi
opts="--diff-merges=first-parent --src-prefix=a/ --dst-prefix=b/ $opts"

# Same arguments, on their own: a rejection here blocks, whatever gitleaks does.
git log -1 --format= $opts >/dev/null || exit 1

tmp=$(mktemp -d) || exit 1
trap 'rm -rf "$tmp"' EXIT
rep=$tmp/rep

# stdin: JSON string bodies, one per line. stdout: the decoded strings.
json_decode() {
  awk '
    function hexval(h,   i, n, d) {
      n = 0
      for (i = 1; i <= length(h); i++) {
        d = index("0123456789abcdef", tolower(substr(h, i, 1)))
        if (d == 0) return -1
        n = n * 16 + d - 1
      }
      return n
    }
    {
      s = $0; out = ""
      while ((i = index(s, "\\")) > 0) {
        out = out substr(s, 1, i - 1)
        c = substr(s, i + 1, 1); s = substr(s, i + 2)
        if (c == "u") {
          h = substr(s, 1, 4); n = hexval(h)
          if (length(h) == 4 && n >= 1 && n < 128) { out = out sprintf("%c", n); s = substr(s, 5) }
          else if (n == 8232) { out = out "\342\200\250"; s = substr(s, 5) }
          else if (n == 8233) { out = out "\342\200\251"; s = substr(s, 5) }
          else if (n == 65533) { out = out "\357\277\275"; s = substr(s, 5) }
          else out = out "\\u"
        }
        else if (c == "n") out = out "\n"
        else if (c == "r") out = out "\r"
        else if (c == "t") out = out "\t"
        else if (c == "b") out = out "\b"
        else if (c == "f") out = out "\f"
        else out = out c
      }
      print out s
    }'
}

: >"$rep"
gitleaks git --redact --no-banner --no-color --exit-code 77 -f json -r "$rep" --log-opts="$opts" .
rc=$?
[ $rc -eq 0 ] && exit 0
if [ $rc -ne 77 ]; then
  echo "gitleaks exited $rc (a scan error, not a leak verdict); push blocked" >&2
  exit 1
fi

sed -n 's/^ *"Fingerprint": "\(.*\)",\{0,1\}$/\1/p' "$rep" | json_decode >"$tmp/fp"
found=0
while IFS= read -r fp; do
  [ -n "$fp" ] || continue
  echo "gitleaks finding: ${fp%$'\r'}"
  found=1
done <"$tmp/fp"
if [ $found -eq 0 ]; then
  echo "gitleaks exited $rc without a readable finding in its report; push blocked" >&2
fi
exit 1
