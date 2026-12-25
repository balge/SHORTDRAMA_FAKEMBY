'use strict';

const crypto = require('node:crypto');

const MAGIC = 'SDFB1';
const KEY_BYTES = 32;
const IV_BYTES = 12; // recommended nonce size for AES-GCM
const TAG_BYTES = 16;

function assertKeyBuffer(keyBuffer) {
  if (!Buffer.isBuffer(keyBuffer) || keyBuffer.length !== KEY_BYTES) {
    throw new Error(`key must be a ${KEY_BYTES}-byte Buffer`);
  }
}

/**
 * Parse a bundle key from a string.
 * Accepts either 64 hex characters or base64 encoding of exactly 32 bytes.
 * Throws on anything else.
 */
function parseKey(str) {
  if (typeof str !== 'string') {
    throw new Error('key must be a string (64 hex chars or base64 of 32 bytes)');
  }
  const s = str.trim();
  if (!s) {
    throw new Error('key is empty (expected 64 hex chars or base64 of 32 bytes)');
  }

  if (/^[0-9a-fA-F]{64}$/.test(s)) {
    return Buffer.from(s, 'hex');
  }

  // Base64 (standard alphabet, padding optional). Validate strictly:
  // Buffer.from(..., 'base64') silently ignores invalid characters,
  // so check the alphabet and require a canonical round-trip.
  if (/^[A-Za-z0-9+/]+={0,2}$/.test(s)) {
    const unpadded = s.replace(/=+$/, '');
    // A base64 string whose unpadded length mod 4 is 1 can never be valid.
    if (unpadded.length % 4 !== 1) {
      const buf = Buffer.from(s, 'base64');
      if (buf.length === KEY_BYTES && buf.toString('base64').replace(/=+$/, '') === unpadded) {
        return buf;
      }
    }
  }

  throw new Error('invalid key: expected 64 hex chars or base64 encoding of 32 bytes');
}

function md5Hex(buffer) {
  return crypto.createHash('md5').update(buffer).digest('hex');
}

function sha256Hex(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

/**
 * Encrypt a bundle object into the .enc file content (a Buffer of JSON text):
 *   { magic: 'SDFB1', iv: base64, tag: base64, data: base64 }
 * where data is the AES-256-GCM ciphertext of JSON.stringify(bundleObj).
 */
function encryptBundle(bundleObj, keyBuffer) {
  assertKeyBuffer(keyBuffer);
  if (bundleObj === null || typeof bundleObj !== 'object') {
    throw new Error('bundleObj must be an object');
  }
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv('aes-256-gcm', keyBuffer, iv, {
    authTagLength: TAG_BYTES,
  });
  const plaintext = Buffer.from(JSON.stringify(bundleObj), 'utf8');
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();

  const envelope = {
    magic: MAGIC,
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    data: ciphertext.toString('base64'),
  };
  return Buffer.from(JSON.stringify(envelope), 'utf8');
}

function decodeBase64Field(value, field) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`invalid bundle: missing "${field}" field`);
  }
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value)) {
    throw new Error(`invalid bundle: "${field}" is not valid base64`);
  }
  return Buffer.from(value, 'base64');
}

/**
 * Decrypt .enc content back into the bundle object.
 * Throws if the envelope is malformed or GCM authentication fails
 * (wrong key or tampered ciphertext/tag/iv).
 */
function decryptBundle(encBuffer, keyBuffer) {
  assertKeyBuffer(keyBuffer);
  if (!Buffer.isBuffer(encBuffer)) {
    throw new Error('encBuffer must be a Buffer');
  }

  let envelope;
  try {
    envelope = JSON.parse(encBuffer.toString('utf8'));
  } catch {
    throw new Error('invalid bundle: content is not JSON');
  }
  if (envelope === null || typeof envelope !== 'object' || envelope.magic !== MAGIC) {
    throw new Error(`invalid bundle: expected magic "${MAGIC}"`);
  }

  const iv = decodeBase64Field(envelope.iv, 'iv');
  const tag = decodeBase64Field(envelope.tag, 'tag');
  const data = decodeBase64Field(envelope.data, 'data');
  if (iv.length !== IV_BYTES) {
    throw new Error(`invalid bundle: iv must be ${IV_BYTES} bytes`);
  }
  if (tag.length !== TAG_BYTES) {
    throw new Error(`invalid bundle: tag must be ${TAG_BYTES} bytes`);
  }

  let plaintext;
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', keyBuffer, iv, {
      authTagLength: TAG_BYTES,
    });
    decipher.setAuthTag(tag);
    plaintext = Buffer.concat([decipher.update(data), decipher.final()]);
  } catch {
    throw new Error('bundle decryption failed: authentication error (wrong key or tampered data)');
  }

  try {
    return JSON.parse(plaintext.toString('utf8'));
  } catch {
    throw new Error('invalid bundle: decrypted content is not JSON');
  }
}

module.exports = {
  MAGIC,
  encryptBundle,
  decryptBundle,
  parseKey,
  md5Hex,
  sha256Hex,
};
