/*
 * The release set: the installer, the update manifest (latest.json) and the
 * SBOMs that are published together.
 *
 * The rule this file exists for: the files that are published are the files
 * that were verified. Nothing here works on "whatever is in the build output
 * right now". Each release attempt gets a folder of its own:
 *
 *   stage        copies the installer and its .sig out of the build output
 *                once, into a new folder nobody else writes to, checks that
 *                pair, and only then writes latest.json and a record
 *                (attempt.json) of the exact files to upload, with their
 *                hashes. A rebuild, or a second attempt, changes nothing in it.
 *   uploadDraft  puts those files on one draft release. It can be run again
 *                after a failure: it looks at what the draft already holds,
 *                adds what is missing and stops on anything that differs.
 *   checkDraft   downloads the release back, requires exactly the recorded
 *                files with the recorded hashes, and runs the full check on
 *                the downloaded copies, which are the ones users will get.
 *
 * Authenticode needs Windows and the upload needs GitHub, so both are passed
 * in (scripts/release-set.mjs supplies the real ones). Everything else is
 * plain Node and is unit tested.
 */
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, join } from 'node:path';

import { hashFile, verifyDigest } from './minisign.mjs';

export const VERSION_PATTERN = /^\d+\.\d+\.\d+$/;
export const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
export const PLATFORM = 'windows-x86_64';
export const MANIFEST_NAME = 'latest.json';
export const RECORD_NAME = 'attempt.json';

/** A manifest is a few hundred bytes plus the release notes. */
const MAX_MANIFEST_BYTES = 64 * 1024;
const MAX_RECORD_BYTES = 64 * 1024;
const MAX_SIGNATURE_BYTES = 4096;
/** A name that is a file in one folder and nothing else. */
const PLAIN_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
/** Windows keeps a just-copied installer open for a moment (virus scan). */
const REMOVE = { recursive: true, force: true, maxRetries: 10, retryDelay: 200 };

export function setupName(version) {
  return `Folio_${version}_x64-setup.exe`;
}

export function sbomNames(version) {
  return [`Folio_${version}_sbom.npm.cyclonedx.json`, `Folio_${version}_sbom.cargo.cyclonedx.json`];
}

export function downloadUrl(repo, version) {
  return `https://github.com/${repo}/releases/download/v${version}/${setupName(version)}`;
}

/** The updater public key the shipped app trusts. */
export function readPublicKey(tauriConfPath) {
  const conf = JSON.parse(readFileSync(tauriConfPath, 'utf8'));
  const key = conf?.plugins?.updater?.pubkey;
  if (typeof key !== 'string' || key.length === 0) {
    throw new Error(`No plugins.updater.pubkey in ${tauriConfPath}`);
  }
  return key;
}

function readCapped(path, limit, what) {
  const size = statSync(path).size;
  if (size > limit) throw new Error(`${what} is ${size} bytes, more than the ${limit} allowed`);
  return readFileSync(path, 'utf8');
}

function describe(error) {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Check one installer against one updater signature.
 *
 * @returns {Promise<{ problems: string[], sha256: string | null }>}
 */
export async function checkPair({
  installerPath,
  signatureText,
  version,
  publicKeyText,
  authenticode,
}) {
  const problems = [];
  let hashes;
  try {
    hashes = await hashFile(installerPath);
  } catch (error) {
    return { problems: [`could not read the installer: ${describe(error)}`], sha256: null };
  }

  const signed = verifyDigest({ digest: hashes.blake2b512, signatureText, publicKeyText });
  if (!signed.ok) {
    problems.push(signed.reason);
  } else {
    // Both fields sit in the trusted comment, which the signature covers. The
    // installed app refuses an update whose signed version is not the version
    // the manifest announces, so a pair renamed to another version must stop
    // here and not in front of users.
    const name = setupName(version);
    if (signed.fields.file !== name) {
      problems.push(
        `the updater signature was made for "${signed.fields.file ?? '(no name)'}", not ${name}`,
      );
    }
    if (signed.fields.version !== version) {
      problems.push(
        `the updater signature was made for version ${signed.fields.version ?? '(none)'}, ` +
          `not ${version}`,
      );
    }
  }

  const windows = await authenticode(installerPath, version);
  if (!windows.ok) problems.push(windows.reason);

  return { problems, sha256: hashes.sha256 };
}

/** Check the fields of a parsed latest.json. */
export function checkManifest(manifest, { version, repo }) {
  if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) {
    return [`${MANIFEST_NAME} is not a JSON object`];
  }
  const problems = [];
  if (manifest.version !== version) {
    problems.push(`${MANIFEST_NAME} is for version ${String(manifest.version)}, not ${version}`);
  }
  if (typeof manifest.notes !== 'string') {
    problems.push(`${MANIFEST_NAME} has no notes`);
  }
  if (typeof manifest.pub_date !== 'string' || Number.isNaN(Date.parse(manifest.pub_date))) {
    problems.push(`${MANIFEST_NAME} has no valid pub_date`);
  }
  const entry = manifest.platforms?.[PLATFORM];
  if (entry === null || typeof entry !== 'object') {
    problems.push(`${MANIFEST_NAME} has no ${PLATFORM} entry`);
    return problems;
  }
  const url = downloadUrl(repo, version);
  if (entry.url !== url) {
    problems.push(`${MANIFEST_NAME} points at ${String(entry.url)}, not ${url}`);
  }
  if (typeof entry.signature !== 'string' || entry.signature.length === 0) {
    problems.push(`${MANIFEST_NAME} has no signature`);
  }
  return problems;
}

/**
 * Check a folder holding an installer and its latest.json: the manifest's
 * fields, its signature against that installer, and the installer's
 * Authenticode signatures.
 *
 * @returns {Promise<{ problems: string[], sha256: string | null }>}
 */
export async function checkSet({ dir, version, repo, publicKeyText, authenticode }) {
  const installerPath = join(dir, setupName(version));
  const manifestPath = join(dir, MANIFEST_NAME);
  const missing = [installerPath, manifestPath].filter((path) => !existsSync(path));
  if (missing.length > 0) {
    return { problems: missing.map((path) => `not found: ${path}`), sha256: null };
  }

  let manifest;
  try {
    manifest = JSON.parse(readCapped(manifestPath, MAX_MANIFEST_BYTES, MANIFEST_NAME));
  } catch (error) {
    return { problems: [`could not read ${manifestPath}: ${describe(error)}`], sha256: null };
  }

  const problems = checkManifest(manifest, { version, repo });
  const signatureText = manifest?.platforms?.[PLATFORM]?.signature;
  const pair = await checkPair({
    installerPath,
    signatureText: typeof signatureText === 'string' ? signatureText : '',
    version,
    publicKeyText,
    authenticode,
  });
  return { problems: [...problems, ...pair.problems], sha256: pair.sha256 };
}

/** The recorded upload list of an attempt folder, checked for shape. */
export function readRecord(attemptDir) {
  const record = JSON.parse(
    readCapped(join(attemptDir, RECORD_NAME), MAX_RECORD_BYTES, RECORD_NAME),
  );
  const filesOk =
    Array.isArray(record?.files) &&
    record.files.length > 0 &&
    record.files.every(
      (file) =>
        typeof file?.name === 'string' &&
        PLAIN_NAME.test(file.name) &&
        typeof file.sha256 === 'string' &&
        /^[0-9a-f]{64}$/.test(file.sha256) &&
        Number.isSafeInteger(file.size),
    );
  if (!filesOk || typeof record.version !== 'string' || typeof record.repo !== 'string') {
    throw new Error(`${join(attemptDir, RECORD_NAME)} is not an attempt record`);
  }
  return record;
}

/**
 * The verified attempts for a version, oldest first. A folder without a
 * record is an attempt that failed or was cut short, and is not listed.
 *
 * @returns {{ id: string, dir: string }[]}
 */
export function listAttempts(stagedRoot, version) {
  if (!existsSync(stagedRoot)) return [];
  return readdirSync(stagedRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.startsWith(`${version}-`))
    .map((entry) => ({ id: entry.name, dir: join(stagedRoot, entry.name) }))
    .filter((attempt) => existsSync(join(attempt.dir, RECORD_NAME)))
    .sort((a, b) => statSync(a.dir).mtimeMs - statSync(b.dir).mtimeMs);
}

/**
 * Copy the installer and its .sig out of the build output into a new attempt
 * folder, check that pair, then write latest.json and the record beside them.
 *
 * Both are written last, and only when every check passed. A failed attempt
 * leaves nothing behind, and no attempt ever touches another's folder.
 *
 * @returns {Promise<{ ok: boolean, id: string | null, dir: string | null,
 *   problems: string[], files: { name: string, sha256: string, size: number }[] }>}
 */
export async function stage({
  bundleDir,
  sbomDir,
  stagedRoot,
  version,
  repo,
  notes,
  publicKeyText,
  authenticode,
  now = () => new Date(),
}) {
  const name = setupName(version);
  const refused = (problems) => ({ ok: false, id: null, dir: null, problems, files: [] });

  const source = join(bundleDir, name);
  const sourceSignature = `${source}.sig`;
  for (const path of [source, sourceSignature]) {
    if (!existsSync(path)) {
      return refused([
        `not found: ${path}\n` +
          'Build first, with TAURI_SIGNING_PRIVATE_KEY (and _PASSWORD if the key has one) set.',
      ]);
    }
  }

  mkdirSync(stagedRoot, { recursive: true });
  // A random suffix: two attempts at one version never share a folder.
  const dir = mkdtempSync(join(stagedRoot, `${version}-`));
  let staged = false;
  try {
    const installerPath = join(dir, name);
    const signaturePath = `${installerPath}.sig`;
    copyFileSync(source, installerPath);
    copyFileSync(sourceSignature, signaturePath);
    const sboms = sbomNames(version).filter((sbom) => existsSync(join(sbomDir, sbom)));
    for (const sbom of sboms) copyFileSync(join(sbomDir, sbom), join(dir, sbom));

    // From here on only the copies are read.
    const signatureText = readCapped(signaturePath, MAX_SIGNATURE_BYTES, 'the .sig file').trim();
    const pair = await checkPair({
      installerPath,
      signatureText,
      version,
      publicKeyText,
      authenticode,
    });
    const manifest = {
      version,
      notes,
      pub_date: now().toISOString(),
      platforms: {
        [PLATFORM]: { signature: signatureText, url: downloadUrl(repo, version) },
      },
    };
    const problems = [...pair.problems, ...checkManifest(manifest, { version, repo })];
    if (problems.length > 0) return refused(problems);

    writeFileSync(join(dir, MANIFEST_NAME), `${JSON.stringify(manifest, null, 2)}\n`);
    const files = [];
    for (const file of [name, MANIFEST_NAME, ...sboms]) {
      const hashes = await hashFile(join(dir, file));
      files.push({ name: file, sha256: hashes.sha256, size: hashes.size });
    }
    const record = { version, repo, createdAt: now().toISOString(), source, files };
    writeFileSync(join(dir, RECORD_NAME), `${JSON.stringify(record, null, 2)}\n`);
    staged = true;
    return { ok: true, id: basename(dir), dir, problems: [], files };
  } finally {
    if (!staged) rmSync(dir, REMOVE);
  }
}

/** Problems with an attempt folder's files against its own record. */
export async function checkAttemptFiles(attemptDir, record) {
  const problems = [];
  for (const file of record.files) {
    const path = join(attemptDir, file.name);
    if (!existsSync(path)) {
      problems.push(`${file.name} is missing from ${attemptDir}`);
      continue;
    }
    const hashes = await hashFile(path);
    if (hashes.sha256 !== file.sha256) {
      problems.push(`${file.name} in ${attemptDir} has changed since it was verified`);
    }
  }
  return problems;
}

/** What a release holds, against the record: nothing else, nothing different. */
function compareAssets(record, assets) {
  const problems = [];
  const missing = [];
  const recorded = new Map(record.files.map((file) => [file.name, file]));
  const seen = new Set();
  for (const asset of assets) {
    const file = recorded.get(asset.name);
    if (!file) {
      problems.push(`the release holds ${asset.name}, which is not part of this attempt`);
    } else if (asset.state !== 'uploaded') {
      problems.push(`${asset.name} on the release is an unfinished upload (state ${asset.state})`);
    } else if (asset.digest !== `sha256:${file.sha256}`) {
      problems.push(
        `${asset.name} on the release is not the verified file ` +
          `(release ${asset.digest ?? 'has no digest'}, verified sha256:${file.sha256})`,
      );
    }
    seen.add(asset.name);
  }
  for (const file of record.files) if (!seen.has(file.name)) missing.push(file.name);
  return { problems, missing };
}

/**
 * Put an attempt's files on one draft release, and say whether the draft now
 * holds exactly those files.
 *
 * Safe to run again after any failure. GitHub's list of the draft's assets,
 * with the SHA-256 it computed for each, is what decides: an upload whose
 * reply was lost counts as done, a file that never arrived is sent again, and
 * a file that differs from the verified one stops everything. Errors from the
 * individual create and upload calls are reported but never trusted.
 *
 * `github` is { listReleases(tag), createDraft({ tag, title, notesFile }),
 * uploadAsset({ tag, path }) }. listReleases returns every release carrying
 * the tag, drafts included: [{ id, draft, assets: [{ name, state, digest }] }].
 *
 * @returns {Promise<{ ok: boolean, problems: string[], releaseId: number | null }>}
 */
export async function uploadDraft({ attemptDir, record, tag, title, notesFile, github, log }) {
  const stopped = (problems, releaseId = null) => ({ ok: false, problems, releaseId });

  const local = await checkAttemptFiles(attemptDir, record);
  if (local.length > 0) return stopped(local);

  const findOne = async () => {
    const releases = await github.listReleases(tag);
    if (releases.length > 1) {
      return {
        problem:
          `${releases.length} releases carry the tag ${tag} ` +
          `(ids ${releases.map((release) => release.id).join(', ')}). Delete the extra ones first.`,
      };
    }
    if (releases.length === 1 && !releases[0].draft) {
      return { problem: `${tag} is already published. A published release is not changed here.` };
    }
    return { release: releases[0] ?? null };
  };

  let found = await findOne();
  if (found.problem) return stopped([found.problem]);
  const warnings = [];
  if (!found.release) {
    log(`creating the draft release ${tag}`);
    try {
      await github.createDraft({ tag, title, notesFile });
    } catch (error) {
      warnings.push(`creating the draft reported: ${describe(error)}`);
    }
    found = await findOne();
    if (found.problem) return stopped([found.problem]);
    if (!found.release) return stopped([...warnings, `the draft release ${tag} was not created`]);
  } else {
    log(`continuing with the existing draft release ${tag} (id ${found.release.id})`);
  }

  const before = compareAssets(record, found.release.assets);
  if (before.problems.length > 0) return stopped(before.problems, found.release.id);

  for (const name of before.missing) {
    log(`uploading ${name}`);
    try {
      await github.uploadAsset({ tag, path: join(attemptDir, name) });
    } catch (error) {
      warnings.push(`uploading ${name} reported: ${describe(error)}`);
    }
  }

  found = await findOne();
  if (found.problem) return stopped([found.problem]);
  if (!found.release) return stopped([`the draft release ${tag} is gone`]);
  const after = compareAssets(record, found.release.assets);
  const problems = [
    ...after.problems,
    ...after.missing.map((name) => `${name} did not reach the release`),
  ];
  if (problems.length > 0) return stopped([...warnings, ...problems], found.release.id);
  for (const warning of warnings) log(`note: ${warning} (the release has the file all the same)`);
  return { ok: true, problems: [], releaseId: found.release.id };
}

/**
 * Check the files downloaded back from a release.
 *
 * The download is checked in full on its own (checkSet), so the result does
 * not rest on any local folder being intact. With an attempt record it must
 * also be exactly the recorded files, which catches an upload that came from
 * somewhere else, an extra file, and a file that never arrived.
 *
 * @returns {Promise<{ problems: string[], sha256: string | null }>}
 */
export async function checkDraft({
  downloadDir,
  record,
  version,
  repo,
  publicKeyText,
  authenticode,
}) {
  const result = await checkSet({ dir: downloadDir, version, repo, publicKeyText, authenticode });
  const problems = [...result.problems];
  if (!record) return { problems, sha256: result.sha256 };

  const downloaded = readdirSync(downloadDir);
  const recorded = new Map(record.files.map((file) => [file.name, file]));
  for (const name of downloaded) {
    const file = recorded.get(name);
    if (!file) {
      problems.push(`the release holds ${name}, which is not part of the staged attempt`);
      continue;
    }
    const hashes = await hashFile(join(downloadDir, name));
    if (hashes.sha256 !== file.sha256) {
      problems.push(`the release's ${name} is not the staged one (SHA-256 differs)`);
    }
  }
  for (const name of recorded.keys()) {
    if (!downloaded.includes(name)) problems.push(`the release is missing ${name}`);
  }
  return { problems, sha256: result.sha256 };
}
