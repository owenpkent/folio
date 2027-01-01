/*
 * Check a Tauri updater signature the way tauri-plugin-updater does: minisign,
 * prehashed (Ed25519 over the BLAKE2b-512 digest of the file).
 *
 * This parses the minisign text format and nothing more. The hashing and the
 * signature check are Node's own (node:crypto).
 *
 * Both inputs are the base64 strings Tauri uses: the `pubkey` in
 * tauri.conf.json, and the contents of the `.sig` file, which is also the
 * `signature` in latest.json. Each decodes to a short text file:
 *
 *   public key   untrusted comment: ...
 *                base64( 'Ed' + key id (8) + public key (32) )
 *
 *   signature    untrusted comment: ...
 *                base64( 'ED' + key id (8) + signature (64) )
 *                trusted comment: timestamp:...<TAB>file:...
 *                base64( signature over the first signature + the comment (64) )
 *
 * The trusted comment is covered by the second signature, so the file name in
 * it can be relied on once that signature checks out.
 */
import { createHash, createPublicKey, verify } from 'node:crypto';
import { createReadStream } from 'node:fs';

/** Longest base64 text accepted for a key or a signature, before any decoding. */
const MAX_TEXT = 4096;
const TRUSTED_PREFIX = 'trusted comment: ';

function fail(reason) {
  return { ok: false, reason };
}

/** The lines of the text file inside a base64 string, or null. */
function innerLines(text) {
  if (typeof text !== 'string' || text.length === 0 || text.length > MAX_TEXT) return null;
  const compact = text.trim();
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) return null;
  return Buffer.from(compact, 'base64').toString('utf8').split(/\r?\n/);
}

/** Strict base64 of an exact decoded length, or null. */
function decodeExact(line, length) {
  const compact = (line ?? '').trim();
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) return null;
  const bytes = Buffer.from(compact, 'base64');
  return bytes.length === length ? bytes : null;
}

function parsePublicKey(text) {
  const lines = innerLines(text);
  if (!lines) return null;
  const bytes = decodeExact(lines[1], 42);
  if (!bytes || bytes.subarray(0, 2).toString('latin1') !== 'Ed') return null;
  return { keyId: bytes.subarray(2, 10), key: bytes.subarray(10, 42) };
}

function parseSignature(text) {
  const lines = innerLines(text);
  if (!lines) return null;
  const bytes = decodeExact(lines[1], 74);
  const globalSignature = decodeExact(lines[3], 64);
  const commentLine = lines[2] ?? '';
  if (!bytes || !globalSignature || !commentLine.startsWith(TRUSTED_PREFIX)) return null;
  return {
    algorithm: bytes.subarray(0, 2).toString('latin1'),
    keyId: bytes.subarray(2, 10),
    signature: bytes.subarray(10, 74),
    trustedComment: commentLine.slice(TRUSTED_PREFIX.length),
    globalSignature,
  };
}

/** `timestamp:1\tfile:a.exe` as { timestamp: '1', file: 'a.exe' }. */
function commentFields(comment) {
  const fields = {};
  for (const part of comment.split('\t')) {
    const colon = part.indexOf(':');
    if (colon > 0) fields[part.slice(0, colon)] = part.slice(colon + 1);
  }
  return fields;
}

/**
 * Verify a signature against the BLAKE2b-512 digest of the signed file.
 *
 * @param {{ digest: Uint8Array, signatureText: string, publicKeyText: string }} input
 * @returns {{ ok: true, fields: Record<string, string> } | { ok: false, reason: string }}
 */
export function verifyDigest({ digest, signatureText, publicKeyText }) {
  const publicKey = parsePublicKey(publicKeyText);
  if (!publicKey) return fail('the updater public key is not a minisign public key');
  const parsed = parseSignature(signatureText);
  if (!parsed) return fail('the updater signature is not a minisign signature');
  if (parsed.algorithm !== 'ED') {
    return fail('the updater signature is not the prehashed kind Tauri writes');
  }
  if (!parsed.keyId.equals(publicKey.keyId)) {
    return fail(
      `the updater signature was made with another key (${hexId(parsed.keyId)}, ` +
        `the app trusts ${hexId(publicKey.keyId)})`,
    );
  }
  if (!(digest instanceof Uint8Array) || digest.length !== 64) {
    return fail('the file digest is not a BLAKE2b-512 digest');
  }
  const key = createPublicKey({
    key: { kty: 'OKP', crv: 'Ed25519', x: publicKey.key.toString('base64url') },
    format: 'jwk',
  });
  if (!verify(null, digest, key, parsed.signature)) {
    return fail('the updater signature does not match the installer');
  }
  const signedComment = Buffer.concat([
    parsed.signature,
    Buffer.from(parsed.trustedComment, 'utf8'),
  ]);
  if (!verify(null, signedComment, key, parsed.globalSignature)) {
    return fail("the updater signature's trusted comment has been altered");
  }
  return { ok: true, fields: commentFields(parsed.trustedComment) };
}

/** minisign prints key ids as the stored bytes reversed, in upper-case hex. */
function hexId(keyId) {
  return Buffer.from(keyId).reverse().toString('hex').toUpperCase();
}

/**
 * Hash a file once, for the signature check and for comparing two copies.
 *
 * @param {string} path
 * @returns {Promise<{ blake2b512: Buffer, sha256: string, size: number }>}
 */
export function hashFile(path) {
  return new Promise((resolvePromise, reject) => {
    const blake = createHash('blake2b512');
    const sha = createHash('sha256');
    let size = 0;
    createReadStream(path)
      .on('data', (chunk) => {
        blake.update(chunk);
        sha.update(chunk);
        size += chunk.length;
      })
      .on('error', reject)
      .on('end', () =>
        resolvePromise({ blake2b512: blake.digest(), sha256: sha.digest('hex'), size }),
      );
  });
}
