#!/usr/bin/env node
/*
 * Stage, upload and check the files of a release. scripts/release/releaseSet.mjs
 * explains why; docs/releasing.md shows where each command sits in a release.
 *
 *   node scripts/release-set.mjs stage --version 1.2.0 --notes "What changed"
 *       Copies the installer and its .sig out of the build output (and this
 *       version's SBOMs out of release/sbom/) into a new folder under
 *       release/staged/, checks them (Authenticode on the installer and on
 *       the folio.exe and uninstall.exe inside it; the updater signature
 *       against the installer, for this version), then writes latest.json
 *       and the list of files to upload. Writes neither if anything fails.
 *
 *   node scripts/release-set.mjs upload --version 1.2.0 --notes-file notes.md
 *       Puts the staged files on the draft release v1.2.0, creating the draft
 *       if there is none, then runs check-draft. Run it again after a
 *       failure: it only adds what is missing.
 *
 *   node scripts/release-set.mjs check-draft --version 1.2.0
 *       Downloads the release back, requires exactly the staged files, and
 *       runs the same checks on the downloaded copies.
 *
 * Options: --repo owner/name; --attempt <folder name> when a version has been
 * staged more than once; --bundle-dir <dir> (stage). There is no flag to skip
 * a check. Exit code 0: good. 1: do not publish. 2: wrong usage.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  REPO_PATTERN,
  VERSION_PATTERN,
  checkDraft,
  listAttempts,
  readPublicKey,
  readRecord,
  setupName,
  stage,
  uploadDraft,
} from './release/releaseSet.mjs';

/** Three signature checks and one extraction take a few seconds. */
const AUTHENTICODE_TIMEOUT_MS = 5 * 60 * 1000;
const GITHUB_TIMEOUT_MS = 2 * 60 * 1000;
const TRANSFER_TIMEOUT_MS = 15 * 60 * 1000;
const COMMANDS = ['stage', 'upload', 'check-draft'];

const scriptsDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = dirname(scriptsDir);

const [command, ...args] = process.argv.slice(2);
function option(name, fallback) {
  const i = args.indexOf(`--${name}`);
  return i !== -1 && args[i + 1] ? args[i + 1] : fallback;
}

class UsageError extends Error {}

function say(message) {
  console.log(`[release-set] ${message}`);
}

function report(problems) {
  for (const problem of problems) console.error(`[release-set] FAIL ${problem}`);
}

/** Where `tauri build` left the installer. */
function defaultBundleDir() {
  const target = process.env.CARGO_TARGET_DIR;
  if (!target) return join(repoRoot, 'src-tauri', 'target', 'release', 'bundle', 'nsis');
  if (!isAbsolute(target)) {
    throw new UsageError(
      `CARGO_TARGET_DIR is a relative path (${target}), so the build output cannot be ` +
        'located reliably. Pass --bundle-dir <folder holding the installer>.',
    );
  }
  return join(target, 'release', 'bundle', 'nsis');
}

/** scripts/verify-release.ps1 on one installer, with a time limit. */
function authenticode(installerPath, version) {
  const result = spawnSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      join(scriptsDir, 'verify-release.ps1'),
      '-Setup',
      installerPath,
      '-ExpectVersion',
      version,
    ],
    { stdio: 'inherit', timeout: AUTHENTICODE_TIMEOUT_MS, windowsHide: true },
  );
  if (result.error) {
    const timedOut = result.error.code === 'ETIMEDOUT';
    return {
      ok: false,
      reason: timedOut
        ? `the Authenticode check did not finish in ${AUTHENTICODE_TIMEOUT_MS / 60000} minutes`
        : `the Authenticode check could not run: ${result.error.message}`,
    };
  }
  if (result.status !== 0) {
    return { ok: false, reason: 'the Authenticode check failed (details above)' };
  }
  return { ok: true };
}

/** Run the GitHub CLI; throw with its message when it fails or stalls. */
function gh(ghArgs, { capture = false, timeout = GITHUB_TIMEOUT_MS } = {}) {
  const result = spawnSync('gh', ghArgs, {
    encoding: 'utf8',
    stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    maxBuffer: 16 * 1024 * 1024,
    timeout,
    windowsHide: true,
  });
  if (result.error) {
    throw new Error(
      result.error.code === 'ETIMEDOUT'
        ? `gh ${ghArgs[0]} ${ghArgs[1]} did not finish in ${timeout / 60000} minutes`
        : `gh could not run: ${result.error.message}`,
    );
  }
  if (result.status !== 0) {
    const detail = capture ? `: ${(result.stderr || '').trim()}` : '';
    throw new Error(`gh ${ghArgs[0]} ${ghArgs[1]} exit ${result.status}${detail}`);
  }
  return capture ? result.stdout : '';
}

function githubFor(repo) {
  return {
    // Every release carrying the tag, drafts included. A draft is not bound to
    // its tag until it is published, so there can be more than one.
    listReleases(tag) {
      const filter =
        `.[] | select(.tag_name == "${tag}") | ` +
        '{id, draft, assets: [.assets[] | {name, state, digest}]}';
      const out = gh(['api', '--paginate', `repos/${repo}/releases?per_page=100`, '--jq', filter], {
        capture: true,
      });
      return out
        .split('\n')
        .filter((line) => line.trim() !== '')
        .map((line) => JSON.parse(line));
    },
    createDraft({ tag, title, notesFile }) {
      if (!notesFile) throw new Error('there is no draft yet: pass --notes-file <release notes>');
      gh([
        'release',
        'create',
        tag,
        '--repo',
        repo,
        '--draft',
        '--verify-tag',
        '--title',
        title,
        '--notes-file',
        notesFile,
      ]);
    },
    uploadAsset({ tag, path }) {
      gh(['release', 'upload', tag, path, '--repo', repo], { timeout: TRANSFER_TIMEOUT_MS });
    },
    download({ tag, dir }) {
      gh(['release', 'download', tag, '--repo', repo, '--dir', dir], {
        timeout: TRANSFER_TIMEOUT_MS,
      });
    },
  };
}

/** The attempt to work with: the one named, or the only one there is. */
function pickAttempt({ stagedRoot, version }) {
  const attempts = listAttempts(stagedRoot, version);
  const wanted = option('attempt');
  if (wanted) {
    const match = attempts.find((attempt) => attempt.id === wanted);
    if (!match) throw new UsageError(`No staged attempt named ${wanted} for ${version}.`);
    return match;
  }
  if (attempts.length > 1) {
    throw new UsageError(
      `${version} has been staged ${attempts.length} times. Say which one with --attempt:\n` +
        attempts.map((attempt) => `  ${attempt.id}`).join('\n'),
    );
  }
  return attempts[0] ?? null;
}

async function runStage({ version, repo, publicKeyText, stagedRoot }) {
  const notes = option('notes');
  if (!notes) throw new UsageError('stage needs --notes "..." (shown in the update prompt).');
  const bundleDir = resolve(option('bundle-dir', defaultBundleDir()));
  say(`staging ${join(bundleDir, setupName(version))}`);

  const result = await stage({
    bundleDir,
    sbomDir: join(repoRoot, 'release', 'sbom'),
    stagedRoot,
    version,
    repo,
    notes,
    publicKeyText,
    authenticode,
  });
  if (!result.ok) {
    report(result.problems);
    console.error(`[release-set] FAILED: nothing staged for ${version}, and no manifest written.`);
    return 1;
  }
  say(`staged and verified as attempt ${result.id}: ${result.dir}`);
  for (const file of result.files) say(`  ${file.sha256}  ${file.name}`);
  if (!result.files.some((file) => file.name.includes('_sbom.'))) {
    say('note: no SBOMs in this attempt. Run "npm run release:sbom" and stage again to ship them.');
  }
  say(`next: npm run release:upload -- --version ${version} --notes-file <release notes>`);
  return 0;
}

async function runCheckDraft({ version, repo, publicKeyText, stagedRoot }, attempt) {
  const tag = `v${version}`;
  const chosen = attempt === undefined ? pickAttempt({ stagedRoot, version }) : attempt;
  const record = chosen ? readRecord(chosen.dir) : null;
  if (!record) {
    say(
      `note: ${version} is not staged on this machine, so the release is checked on its ` +
        'own and not compared with a staged attempt',
    );
  }

  const github = githubFor(repo);
  const releases = github.listReleases(tag);
  if (releases.length !== 1) {
    report([`${releases.length} releases carry the tag ${tag}; there must be exactly one`]);
    return 1;
  }

  // A folder nobody else has written to: created here, under a random name.
  const downloadDir = mkdtempSync(join(tmpdir(), 'folio-release-'));
  try {
    github.download({ tag, dir: downloadDir });
    const result = await checkDraft({
      downloadDir,
      record,
      version,
      repo,
      publicKeyText,
      authenticode,
    });
    if (result.problems.length > 0) {
      report(result.problems);
      console.error(`[release-set] FAILED: do not publish ${tag}.`);
      return 1;
    }
    say(
      `${tag} on ${repo} (${releases[0].draft ? 'draft' : 'published'}) is good: fully ` +
        `signed, its manifest matches its installer${record ? `, and it is attempt ${chosen.id}` : ''}.`,
    );
    say(`installer SHA-256 ${result.sha256}`);
    return 0;
  } finally {
    rmSync(downloadDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}

async function runUpload(context) {
  const { version, repo, stagedRoot } = context;
  const attempt = pickAttempt({ stagedRoot, version });
  if (!attempt) {
    report([`${version} is not staged. Run "npm run release:stage" first.`]);
    return 1;
  }
  const notesFile = option('notes-file');
  if (notesFile && !existsSync(notesFile)) {
    throw new UsageError(`--notes-file not found: ${notesFile}`);
  }
  const tag = `v${version}`;
  const result = await uploadDraft({
    attemptDir: attempt.dir,
    record: readRecord(attempt.dir),
    tag,
    title: `Folio ${version}`,
    notesFile,
    github: githubFor(repo),
    log: say,
  });
  if (!result.ok) {
    report(result.problems);
    console.error(
      `[release-set] FAILED: the draft ${tag} is not complete. Fix what is named above ` +
        'and run this again; it only adds what is missing.',
    );
    return 1;
  }
  say(`the draft ${tag} holds exactly the files of attempt ${attempt.id}; checking the download`);
  return runCheckDraft(context, attempt);
}

async function main() {
  if (!COMMANDS.includes(command)) throw new UsageError('');
  const version = option('version');
  // The version becomes part of file paths, a URL and command lines.
  if (!version || !VERSION_PATTERN.test(version)) {
    throw new UsageError('--version must look like 1.2.3.');
  }
  const repo = option('repo', 'owenpkent/folio');
  if (!REPO_PATTERN.test(repo)) throw new UsageError('--repo must look like owner/name.');
  if (process.platform !== 'win32') {
    console.error(
      '[release-set] This runs on the Windows release host: the installer has to be ' +
        'checked for its Authenticode signatures, and only Windows can do that.',
    );
    return 1;
  }

  const context = {
    version,
    repo,
    publicKeyText: readPublicKey(join(repoRoot, 'src-tauri', 'tauri.conf.json')),
    stagedRoot: join(repoRoot, 'release', 'staged'),
  };
  if (command === 'stage') return runStage(context);
  if (command === 'upload') return runUpload(context);
  return runCheckDraft(context);
}

// exitCode, not exit(): output still in the pipe is not cut off.
main().then(
  (code) => {
    process.exitCode = code;
  },
  (error) => {
    if (error instanceof UsageError) {
      if (error.message) console.error(`${error.message}\n`);
      console.error(
        'Usage:\n' +
          '  node scripts/release-set.mjs stage --version <x.y.z> --notes "..." [--bundle-dir <dir>]\n' +
          '  node scripts/release-set.mjs upload --version <x.y.z> --notes-file <file>\n' +
          '  node scripts/release-set.mjs check-draft --version <x.y.z>\n' +
          'All take --repo owner/name; upload and check-draft take --attempt <folder name>.',
      );
      process.exitCode = 2;
      return;
    }
    console.error(`[release-set] FAILED: ${error instanceof Error ? error.message : error}`);
    process.exitCode = 1;
  },
);
