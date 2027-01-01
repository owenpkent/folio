// @vitest-environment node
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { hashFile, verifyDigest } from './minisign.mjs';
import {
  MANIFEST_NAME,
  RECORD_NAME,
  checkDraft,
  checkSet,
  listAttempts,
  readRecord,
  sbomNames,
  setupName,
  stage,
  uploadDraft,
} from './releaseSet.mjs';

const REPO = 'owenpkent/folio';

// --- A signer that writes what the Tauri CLI writes --------------------------

function makeKey(keyId = randomBytes(8)) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const raw = Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url');
  const line = Buffer.concat([Buffer.from('Ed'), keyId, raw]).toString('base64');
  const text = `untrusted comment: minisign public key\n${line}\n`;
  return { privateKey, keyId, publicKeyText: Buffer.from(text).toString('base64') };
}

function signBytes(key, bytes, comment, algorithm = 'ED') {
  const digest = createHash('blake2b512').update(bytes).digest();
  const signature = sign(null, digest, key.privateKey);
  const global = sign(null, Buffer.concat([signature, Buffer.from(comment)]), key.privateKey);
  const line = Buffer.concat([Buffer.from(algorithm), key.keyId, signature]).toString('base64');
  const text =
    'untrusted comment: signature from tauri secret key\n' +
    `${line}\ntrusted comment: ${comment}\n${global.toString('base64')}\n`;
  return Buffer.from(text).toString('base64');
}

function comment(version, file = setupName(version)) {
  return `timestamp:1798666062\tfile:${file}\tversion:${version}`;
}

function blake(bytes) {
  return createHash('blake2b512').update(bytes).digest();
}

function sha256(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

// --- The updater signature --------------------------------------------------

describe('verifyDigest', () => {
  // The published Folio 1.1.0: the app's real public key, the signature from
  // its latest.json, and the BLAKE2b-512 digest of its 9 MB installer. This is
  // the one case here that the Tauri CLI signed and not this file.
  const published = {
    publicKeyText:
      'dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IDk1RTEwMzg5QzY0QTc0NjkKUldScGRFckdpUVBobGIzcGNEZnFCTGpDc0ZXdVR2dEZ3eEZCZkt3Mk5PTlhiM291cUFPdlUzNlQK',
    signatureText:
      'dW50cnVzdGVkIGNvbW1lbnQ6IHNpZ25hdHVyZSBmcm9tIHRhdXJpIHNlY3JldCBrZXkKUlVScGRFckdpUVBobFF3OEZXUnEzaFczVnVZeml1UmZMNFFtT3dJbmdjUHRSQThTUFJkMTlSSlNsQ3NwL2RIYS9BVTBpeXRUaUJJaE52YlJYaVI3QmkwUnRDam1OQThKdkFRPQp0cnVzdGVkIGNvbW1lbnQ6IHRpbWVzdGFtcDoxNzk4NjY2MDYyCWZpbGU6Rm9saW9fMS4xLjBfeDY0LXNldHVwLmV4ZQl2ZXJzaW9uOjEuMS4wCldHallaS3dIRkFyRDk4YUp0RU9qcC8vMGs3a1dITEZCc3o5TGRkdFlYMDIrMlY0cVBqem5HNkVyNmhENDlLWjhoTGZ3cXdSR1kyNGFZZEUvM1hFS0NRPT0K',
    digest: Buffer.from(
      'H6TuPhY805qTC1PEAtbUiNFS1HQcg81eH5XHOn47gkvLGo4Mwm4llRpa1rYMRvEfRWnyg0HtVni1PZjkV8hQXw==',
      'base64',
    ),
  };

  it('accepts the published 1.1.0 signature and reads its signed fields', () => {
    expect(verifyDigest(published)).toEqual({
      ok: true,
      fields: { timestamp: '1798666062', file: 'Folio_1.1.0_x64-setup.exe', version: '1.1.0' },
    });
  });

  it('refuses the published signature for any other file', () => {
    const digest = Buffer.from(published.digest);
    digest[0] ^= 1;
    expect(verifyDigest({ ...published, digest })).toEqual({
      ok: false,
      reason: 'the updater signature does not match the installer',
    });
  });

  const key = makeKey();
  const bytes = Buffer.from('an installer');
  const good = {
    digest: blake(bytes),
    signatureText: signBytes(key, bytes, comment('1.2.0')),
    publicKeyText: key.publicKeyText,
  };

  it('accepts a signature made the way the Tauri CLI makes one', () => {
    expect(verifyDigest(good).ok).toBe(true);
  });

  it('refuses a signature made with another key, and names both', () => {
    const other = makeKey(Buffer.from('0102030405060708', 'hex'));
    const result = verifyDigest({
      ...good,
      signatureText: signBytes(other, bytes, comment('1.2.0')),
    });
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/made with another key \(0807060504030201,/);
  });

  it('refuses another key that claims the same key id', () => {
    const impostor = makeKey(key.keyId);
    const result = verifyDigest({
      ...good,
      signatureText: signBytes(impostor, bytes, comment('1.2.0')),
    });
    expect(result).toEqual({
      ok: false,
      reason: 'the updater signature does not match the installer',
    });
  });

  it('refuses a trusted comment edited after signing', () => {
    const text = Buffer.from(good.signatureText, 'base64').toString('utf8');
    const edited = Buffer.from(text.replace('version:1.2.0', 'version:1.3.0')).toString('base64');
    expect(verifyDigest({ ...good, signatureText: edited })).toEqual({
      ok: false,
      reason: "the updater signature's trusted comment has been altered",
    });
  });

  it('refuses a signature that is not the prehashed kind', () => {
    const legacy = signBytes(key, bytes, comment('1.2.0'), 'Ed');
    expect(verifyDigest({ ...good, signatureText: legacy }).ok).toBe(false);
  });

  it.each([
    ['empty', ''],
    ['not base64', 'not base64!'],
    ['base64 of something else', Buffer.from('hello\nworld\n').toString('base64')],
    ['far too long', 'A'.repeat(100_000)],
    ['not a string', 42],
  ])('refuses a signature that is %s', (_name, signatureText) => {
    expect(verifyDigest({ ...good, signatureText })).toEqual({
      ok: false,
      reason: 'the updater signature is not a minisign signature',
    });
  });

  it('refuses a public key that is not one', () => {
    expect(verifyDigest({ ...good, publicKeyText: good.signatureText }).ok).toBe(false);
  });
});

// --- Staging, uploading, checking -------------------------------------------

describe('the release set', () => {
  const key = makeKey();
  const signed = async () => ({ ok: true });
  let root;
  let bundleDir;
  let sbomDir;
  let stagedRoot;

  /** Put a "build" of `version` in the bundle folder, signed for `signedAs`. */
  function build(version, { signedAs = version, signer = key, bytes = randomBytes(4096) } = {}) {
    const installer = join(bundleDir, setupName(version));
    writeFileSync(installer, bytes);
    writeFileSync(`${installer}.sig`, `${signBytes(signer, bytes, comment(signedAs))}\n`);
    return bytes;
  }

  function stageIt(version, overrides = {}) {
    return stage({
      bundleDir,
      sbomDir,
      stagedRoot,
      version,
      repo: REPO,
      notes: 'What changed',
      publicKeyText: key.publicKeyText,
      authenticode: signed,
      ...overrides,
    });
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'folio-release-test-'));
    bundleDir = join(root, 'bundle');
    sbomDir = join(root, 'sbom');
    stagedRoot = join(root, 'staged');
    mkdirSync(bundleDir);
    mkdirSync(sbomDir);
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  describe('stage', () => {
    it('writes a manifest and a record of the exact files to upload', async () => {
      const bytes = build('1.2.0');
      for (const name of sbomNames('1.2.0')) writeFileSync(join(sbomDir, name), `{"${name}":1}`);
      writeFileSync(join(sbomDir, sbomNames('1.1.0')[0]), '{}');

      const result = await stageIt('1.2.0', { now: () => new Date('2027-01-05T10:00:00Z') });

      expect(result.problems).toEqual([]);
      expect(result.id).toMatch(/^1\.2\.0-.+/);
      const manifest = JSON.parse(readFileSync(join(result.dir, MANIFEST_NAME), 'utf8'));
      expect(manifest).toEqual({
        version: '1.2.0',
        notes: 'What changed',
        pub_date: '2027-01-05T10:00:00.000Z',
        platforms: {
          'windows-x86_64': {
            signature: readFileSync(join(bundleDir, `${setupName('1.2.0')}.sig`), 'utf8').trim(),
            url: 'https://github.com/owenpkent/folio/releases/download/v1.2.0/Folio_1.2.0_x64-setup.exe',
          },
        },
      });
      // This version's SBOMs travel with it; another version's do not.
      const record = readRecord(result.dir);
      expect(record.files.map((file) => file.name)).toEqual([
        setupName('1.2.0'),
        MANIFEST_NAME,
        ...sbomNames('1.2.0'),
      ]);
      expect(record.files[0]).toEqual({
        name: setupName('1.2.0'),
        sha256: createHash('sha256').update(bytes).digest('hex'),
        size: 4096,
      });
      // What stage wrote is what the check on a release accepts.
      const check = await checkSet({
        dir: result.dir,
        version: '1.2.0',
        repo: REPO,
        publicKeyText: key.publicKeyText,
        authenticode: signed,
      });
      expect(check.problems).toEqual([]);
    });

    it('hands the staged copy, not the build output, to the Authenticode check', async () => {
      build('1.2.0');
      const seen = [];
      const result = await stageIt('1.2.0', {
        authenticode: async (path, version) => {
          seen.push([path, version]);
          return { ok: true };
        },
      });
      expect(seen).toEqual([[join(result.dir, setupName('1.2.0')), '1.2.0']]);
    });

    async function expectNothingStaged(result, reason) {
      expect(result.ok).toBe(false);
      expect(result.problems.join('\n')).toMatch(reason);
      // No manifest anywhere, and no folder left behind.
      expect(existsSync(stagedRoot) ? readdirSync(stagedRoot) : []).toEqual([]);
    }

    it('writes no manifest when the installer is not fully signed', async () => {
      build('1.2.0');
      const result = await stageIt('1.2.0', {
        authenticode: async () => ({ ok: false, reason: 'the Authenticode check failed' }),
      });
      await expectNothingStaged(result, /Authenticode check failed/);
    });

    it('writes no manifest when the .sig belongs to an earlier build', async () => {
      build('1.2.0');
      writeFileSync(join(bundleDir, setupName('1.2.0')), randomBytes(4096)); // rebuilt, .sig stale
      await expectNothingStaged(await stageIt('1.2.0'), /does not match the installer/);
    });

    it('writes no manifest when the .sig was made with another key', async () => {
      build('1.2.0', { signer: makeKey() });
      await expectNothingStaged(await stageIt('1.2.0'), /made with another key/);
    });

    // A valid pair, renamed. The signature still verifies, but it was made for
    // 1.1.0, and the installed app would refuse it as an update to 1.1.1.
    it('writes no manifest for a signed pair renamed to another version', async () => {
      build('1.1.1', { signedAs: '1.1.0' });
      const result = await stageIt('1.1.1');
      await expectNothingStaged(result, /made for version 1\.1\.0, not 1\.1\.1/);
      expect(result.problems.join('\n')).toMatch(
        /made for "Folio_1\.1\.0_x64-setup\.exe", not Folio_1\.1\.1_x64-setup\.exe/,
      );
    });

    it('writes no manifest when the signature does not say which version it is for', async () => {
      const bytes = randomBytes(64);
      const installer = join(bundleDir, setupName('1.2.0'));
      writeFileSync(installer, bytes);
      const unversioned = `timestamp:1\tfile:${setupName('1.2.0')}`;
      writeFileSync(`${installer}.sig`, signBytes(key, bytes, unversioned));
      await expectNothingStaged(await stageIt('1.2.0'), /made for version \(none\)/);
    });

    it('refuses when the build has no .sig, before creating anything', async () => {
      build('1.2.0');
      rmSync(join(bundleDir, `${setupName('1.2.0')}.sig`));
      await expectNothingStaged(await stageIt('1.2.0'), /not found: .*\.sig/);
    });

    it('is not changed by a rebuild of the same version', async () => {
      build('1.2.0');
      const first = await stageIt('1.2.0');
      const before = sha256(join(first.dir, setupName('1.2.0')));

      build('1.2.0'); // new bytes, same names
      const second = await stageIt('1.2.0');

      expect(second.dir).not.toBe(first.dir);
      expect(sha256(join(first.dir, setupName('1.2.0')))).toBe(before);
      expect(sha256(join(second.dir, setupName('1.2.0')))).not.toBe(before);
      expect(
        listAttempts(stagedRoot, '1.2.0')
          .map((attempt) => attempt.id)
          .sort(),
      ).toEqual([first.id, second.id].sort());
    });

    it('keeps two overlapping attempts apart when the second fails partway', async () => {
      build('1.2.0');
      let release;
      const held = new Promise((resolve) => {
        release = resolve;
      });
      let firstDir;
      const first = stageIt('1.2.0', {
        authenticode: async (path) => {
          firstDir = join(path, '..');
          await held; // the first attempt is still being verified...
          return { ok: true };
        },
      });
      await expect.poll(() => firstDir).toBeDefined();
      const during = readdirSync(firstDir).sort();

      build('1.2.0'); // ...when a rebuild lands and a second attempt starts and fails
      const second = await stageIt('1.2.0', {
        authenticode: async () => ({ ok: false, reason: 'unsigned' }),
      });
      expect(second.ok).toBe(false);
      expect(readdirSync(firstDir).sort()).toEqual(during);

      release();
      const done = await first;
      expect(done.ok).toBe(true);
      expect(listAttempts(stagedRoot, '1.2.0').map((attempt) => attempt.dir)).toEqual([done.dir]);
      const check = await checkSet({
        dir: done.dir,
        version: '1.2.0',
        repo: REPO,
        publicKeyText: key.publicKeyText,
        authenticode: signed,
      });
      expect(check.problems).toEqual([]);
    });
  });

  // --- A stand-in for GitHub -------------------------------------------------

  /**
   * Releases held in memory. `lose` names calls whose reply is lost (the work
   * is done, then the call throws); `drop` names calls that fail outright.
   */
  function fakeGithub({ lose = [], drop = [] } = {}) {
    const releases = [];
    const calls = [];
    let nextId = 100;
    const act = (name, work) => {
      calls.push(name);
      if (drop.includes(name)) {
        drop.splice(drop.indexOf(name), 1);
        throw new Error(`${name}: connection reset`);
      }
      work();
      if (lose.includes(name)) {
        lose.splice(lose.indexOf(name), 1);
        throw new Error(`${name}: connection lost`);
      }
    };
    return {
      releases,
      calls,
      listReleases: async (tag) => {
        calls.push('list');
        return structuredClone(releases.filter((release) => release.tag === tag));
      },
      createDraft: async ({ tag }) =>
        act('create', () => releases.push({ id: nextId++, tag, draft: true, assets: [] })),
      uploadAsset: async ({ tag, path }) =>
        act(`upload ${basename(path)}`, () =>
          releases
            .find((release) => release.tag === tag)
            .assets.push({
              name: basename(path),
              state: 'uploaded',
              digest: `sha256:${sha256(path)}`,
            }),
        ),
    };
  }

  describe('uploadDraft', () => {
    let attempt;
    let names;
    beforeEach(async () => {
      build('1.2.0');
      writeFileSync(join(sbomDir, sbomNames('1.2.0')[0]), '{"sbom":1}');
      attempt = await stageIt('1.2.0');
      names = attempt.files.map((file) => file.name);
    });

    function upload(github) {
      return uploadDraft({
        attemptDir: attempt.dir,
        record: readRecord(attempt.dir),
        tag: 'v1.2.0',
        title: 'Folio 1.2.0',
        notesFile: 'notes.md',
        github,
        log: () => {},
      });
    }
    const assetNames = (github) => github.releases[0].assets.map((asset) => asset.name);

    it('creates one draft holding exactly the staged files', async () => {
      const github = fakeGithub();
      const result = await upload(github);
      expect(result).toEqual({ ok: true, problems: [], releaseId: 100 });
      expect(github.releases).toHaveLength(1);
      expect(assetNames(github)).toEqual(names);
    });

    it('does nothing more when run a second time', async () => {
      const github = fakeGithub();
      await upload(github);
      github.calls.length = 0;
      expect((await upload(github)).ok).toBe(true);
      expect(github.calls.filter((call) => call !== 'list')).toEqual([]);
    });

    it('carries on when the reply to creating the draft is lost', async () => {
      const github = fakeGithub({ lose: ['create'] });
      expect((await upload(github)).ok).toBe(true);
      expect(github.releases).toHaveLength(1);
    });

    it('counts an upload as done when only its reply was lost', async () => {
      const github = fakeGithub({ lose: [`upload ${MANIFEST_NAME}`] });
      expect((await upload(github)).ok).toBe(true);
      expect(assetNames(github)).toEqual(names);
    });

    it('fails when a file never arrives, and a retry adds only that file to the same draft', async () => {
      const github = fakeGithub({ drop: [`upload ${MANIFEST_NAME}`] });
      const first = await upload(github);
      expect(first.ok).toBe(false);
      expect(first.problems.join('\n')).toMatch(/latest\.json did not reach the release/);
      // No usable release yet: the manifest is the file that is missing.
      expect(assetNames(github)).not.toContain(MANIFEST_NAME);

      github.calls.length = 0;
      const second = await upload(github);
      expect(second.ok).toBe(true);
      expect(github.releases).toHaveLength(1);
      expect(github.calls.filter((call) => call !== 'list')).toEqual([`upload ${MANIFEST_NAME}`]);
      expect(assetNames(github).sort()).toEqual([...names].sort());
    });

    it('stops, uploading nothing, when the draft holds different bytes under a staged name', async () => {
      const github = fakeGithub();
      github.releases.push({
        id: 7,
        tag: 'v1.2.0',
        draft: true,
        assets: [
          { name: setupName('1.2.0'), state: 'uploaded', digest: `sha256:${'0'.repeat(64)}` },
        ],
      });
      const result = await upload(github);
      expect(result.ok).toBe(false);
      expect(result.problems.join('\n')).toMatch(/is not the verified file/);
      expect(github.calls.filter((call) => call !== 'list')).toEqual([]);
    });

    it.each([
      [
        'an unfinished upload',
        { name: MANIFEST_NAME, state: 'starter', digest: null },
        /unfinished upload/,
      ],
      [
        'a file that is not staged',
        { name: 'extra.zip', state: 'uploaded', digest: 'sha256:00' },
        /not part of this attempt/,
      ],
      [
        'an asset with no digest',
        { name: MANIFEST_NAME, state: 'uploaded', digest: null },
        /has no digest/,
      ],
    ])('stops when the draft holds %s', async (_name, asset, reason) => {
      const github = fakeGithub();
      github.releases.push({ id: 7, tag: 'v1.2.0', draft: true, assets: [asset] });
      const result = await upload(github);
      expect(result.ok).toBe(false);
      expect(result.problems.join('\n')).toMatch(reason);
      expect(github.calls.filter((call) => call !== 'list')).toEqual([]);
    });

    it('never touches a published release', async () => {
      const github = fakeGithub();
      github.releases.push({ id: 7, tag: 'v1.2.0', draft: false, assets: [] });
      const result = await upload(github);
      expect(result.problems.join('\n')).toMatch(/already published/);
      expect(github.calls.filter((call) => call !== 'list')).toEqual([]);
    });

    it('stops when two drafts carry the tag', async () => {
      const github = fakeGithub();
      github.releases.push({ id: 7, tag: 'v1.2.0', draft: true, assets: [] });
      github.releases.push({ id: 8, tag: 'v1.2.0', draft: true, assets: [] });
      const result = await upload(github);
      expect(result.problems.join('\n')).toMatch(/2 releases carry the tag v1\.2\.0 \(ids 7, 8\)/);
    });

    it('stops before talking to GitHub when a staged file has changed', async () => {
      writeFileSync(join(attempt.dir, setupName('1.2.0')), randomBytes(4096));
      const github = fakeGithub();
      const result = await upload(github);
      expect(result.problems.join('\n')).toMatch(/has changed since it was verified/);
      expect(github.calls).toEqual([]);
    });
  });

  describe('checkDraft', () => {
    let attempt;
    let downloadDir;
    beforeEach(async () => {
      build('1.2.0');
      writeFileSync(join(sbomDir, sbomNames('1.2.0')[0]), '{"sbom":1}');
      attempt = await stageIt('1.2.0');
      downloadDir = join(root, 'download');
      mkdirSync(downloadDir);
      for (const file of attempt.files) {
        copyFileSync(join(attempt.dir, file.name), join(downloadDir, file.name));
      }
    });

    function check(overrides = {}) {
      return checkDraft({
        downloadDir,
        record: readRecord(attempt.dir),
        version: '1.2.0',
        repo: REPO,
        publicKeyText: key.publicKeyText,
        authenticode: signed,
        ...overrides,
      });
    }

    it('accepts a download that is exactly the staged attempt', async () => {
      const result = await check();
      expect(result.problems).toEqual([]);
      expect(result.sha256).toBe(attempt.files[0].sha256);
    });

    it('runs the Authenticode check on the downloaded installer', async () => {
      const result = await check({ authenticode: async () => ({ ok: false, reason: 'unsigned' }) });
      expect(result.problems).toEqual(['unsigned']);
    });

    // Fully signed and self-consistent, but not what was staged: a second
    // build of the same version, uploaded from somewhere else.
    it('refuses a valid release set that is not the staged one', async () => {
      build('1.2.0');
      const other = await stageIt('1.2.0');
      for (const name of [setupName('1.2.0'), MANIFEST_NAME]) {
        copyFileSync(join(other.dir, name), join(downloadDir, name));
      }
      const result = await check();
      expect(result.problems).toEqual([
        `the release's ${setupName('1.2.0')} is not the staged one (SHA-256 differs)`,
        `the release's ${MANIFEST_NAME} is not the staged one (SHA-256 differs)`,
      ]);
    });

    it('refuses a release with a file missing or a file added', async () => {
      rmSync(join(downloadDir, sbomNames('1.2.0')[0]));
      writeFileSync(join(downloadDir, 'extra.zip'), 'x');
      const result = await check();
      expect(result.problems).toEqual([
        'the release holds extra.zip, which is not part of the staged attempt',
        `the release is missing ${sbomNames('1.2.0')[0]}`,
      ]);
    });

    it('refuses a manifest whose signature is for another installer', async () => {
      writeFileSync(join(downloadDir, setupName('1.2.0')), randomBytes(4096));
      const result = await check({ record: null });
      expect(result.problems).toEqual(['the updater signature does not match the installer']);
    });

    it('checks a release on its own when nothing is staged here', async () => {
      expect((await check({ record: null })).problems).toEqual([]);
    });
  });

  it('refuses a record that names a file outside its folder', async () => {
    build('1.2.0');
    const attempt = await stageIt('1.2.0');
    const path = join(attempt.dir, RECORD_NAME);
    const record = JSON.parse(readFileSync(path, 'utf8'));
    record.files[0].name = '../elsewhere.exe';
    writeFileSync(path, JSON.stringify(record));
    expect(() => readRecord(attempt.dir)).toThrow(/is not an attempt record/);
  });

  it('hashes a file the same way in one pass as node:crypto does in two', async () => {
    const bytes = build('1.2.0');
    const hashes = await hashFile(join(bundleDir, setupName('1.2.0')));
    expect(hashes.size).toBe(4096);
    expect(hashes.blake2b512.equals(blake(bytes))).toBe(true);
    expect(hashes.sha256).toBe(createHash('sha256').update(bytes).digest('hex'));
  });
});
