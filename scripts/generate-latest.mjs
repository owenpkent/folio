#!/usr/bin/env node
/*
 * Generate release/latest.json for tauri-plugin-updater.
 *
 *   node scripts/generate-latest.mjs --version 0.1.0 --notes "What changed"
 *
 * Reads the signed NSIS installer's minisign .sig sidecar from the Tauri
 * bundle output and writes a manifest pointing at the GitHub release download
 * URL. Requires the build to have run with TAURI_SIGNING_PRIVATE_KEY set so
 * the .sig sidecar exists (see docs/build/WINDOWS or the release steps).
 *
 * It first runs scripts/verify-release.ps1 and stops if the installer, or the
 * folio.exe or uninstall.exe inside it, is not signed. A build can succeed
 * unsigned (the token was not plugged in; NSIS ignored a signing failure on
 * the uninstaller), and this manifest is what tells every installed copy to
 * download it, so it is the last place to refuse.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
function arg(name, fallback) {
  const i = args.indexOf(`--${name}`);
  return i !== -1 && args[i + 1] ? args[i + 1] : fallback;
}

const version = arg('version');
if (!version) {
  console.error(
    'Usage: node scripts/generate-latest.mjs --version <x.y.z> [--notes "..."] [--repo owner/name]',
  );
  process.exit(1);
}
// The version becomes part of file paths and a URL.
if (!/^\d+\.\d+\.\d+$/.test(version)) {
  console.error(`Not a version (expected x.y.z): ${version}`);
  process.exit(1);
}
const notes = arg('notes', `Folio ${version}`);
const repo = arg('repo', 'owenpkent/folio');

const setup = `Folio_${version}_x64-setup.exe`;
const sigPath = resolve('src-tauri/target/release/bundle/nsis', `${setup}.sig`);
if (!existsSync(sigPath)) {
  console.error(
    `Signature not found: ${sigPath}\n` +
      'Build with TAURI_SIGNING_PRIVATE_KEY (and _PASSWORD if the key has one) set first.',
  );
  process.exit(1);
}

if (process.platform !== 'win32') {
  console.error(
    'The manifest is generated on the Windows release host: the installer has to be\n' +
      'checked for its Authenticode signatures first, and only Windows can do that.',
  );
  process.exit(1);
}
const verifyScript = resolve(dirname(fileURLToPath(import.meta.url)), 'verify-release.ps1');
const verified = spawnSync(
  'powershell.exe',
  ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', verifyScript, '-Version', version],
  { stdio: 'inherit' },
);
if (verified.status !== 0) {
  console.error(
    `\nNo manifest written: ${setup} is not fully signed (see above).\n` +
      'Rebuild with the token plugged in, then run this again.',
  );
  process.exit(1);
}

const signature = readFileSync(sigPath, 'utf8').trim();
const url = `https://github.com/${repo}/releases/download/v${version}/${setup}`;

const manifest = {
  version,
  notes,
  pub_date: new Date().toISOString(),
  platforms: {
    'windows-x86_64': { signature, url },
  },
};

mkdirSync(resolve('release'), { recursive: true });
const out = resolve('release/latest.json');
writeFileSync(out, `${JSON.stringify(manifest, null, 2)}\n`);
console.log(`Wrote ${out} for v${version} (windows-x86_64)`);
