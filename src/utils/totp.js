import crypto from "node:crypto";

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/**
 * Encode a Buffer as unpadded RFC 4648 Base32.
 *
 * @param {Buffer} buffer
 * @returns {string}
 */
export function encodeBase32(buffer) {
  let bits = 0;
  let value = 0;
  let output = "";

  for (const byte of buffer) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }

  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return output;
}

/**
 * Decode an RFC 4648 Base32 string to a Buffer.
 *
 * @param {string} base32
 * @returns {Buffer}
 */
export function decodeBase32(base32) {
  const clean = String(base32 || "")
    .toUpperCase()
    .replace(/=+$/g, "")
    .replace(/\s+/g, "");

  let bits = 0;
  let value = 0;
  const bytes = [];

  for (const char of clean) {
    const idx = BASE32_ALPHABET.indexOf(char);
    if (idx === -1) {
      throw new Error("Invalid Base32 character in TOTP secret.");
    }
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }

  return Buffer.from(bytes);
}

/**
 * Generate a 160-bit Base32 TOTP secret.
 *
 * @returns {string}
 */
export function generateTotpSecret() {
  return encodeBase32(crypto.randomBytes(20));
}

/**
 * Compute a 6-digit RFC 6238 SHA-1 TOTP code for a given time step offset.
 *
 * @param {string} secret
 * @param {number} [stepOffset=0]
 * @param {number} [periodSeconds=30]
 * @param {number} [timestampMs=Date.now()]
 * @returns {string}
 */
export function generateTotpCode(
  secret,
  stepOffset = 0,
  periodSeconds = 30,
  timestampMs = Date.now(),
) {
  const key = decodeBase32(secret);
  const counter = Math.floor(timestampMs / 1000 / periodSeconds) + stepOffset;
  const counterBuf = Buffer.alloc(8);
  counterBuf.writeBigUInt64BE(BigInt(counter));

  const hmac = crypto.createHmac("sha1", key).update(counterBuf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const binary =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);

  return String(binary % 1_000_000).padStart(6, "0");
}

/**
 * Timing-safe verification of a 6-digit TOTP code within +/- 1 time step.
 *
 * @param {string|null|undefined} secret
 * @param {string|null|undefined} candidate
 * @param {number} [window=1]
 * @returns {boolean}
 */
export function verifyTotpCode(secret, candidate, window = 1) {
  if (!secret || typeof candidate !== "string") return false;
  const cleanCode = candidate.replace(/[\s-]+/g, "");
  if (!/^\d{6}$/.test(cleanCode)) return false;

  const candidateBuf = Buffer.from(cleanCode, "utf8");
  let matched = false;
  for (let offset = -window; offset <= window; offset += 1) {
    const expected = generateTotpCode(secret, offset);
    const expectedBuf = Buffer.from(expected, "utf8");
    if (
      candidateBuf.length === expectedBuf.length &&
      crypto.timingSafeEqual(candidateBuf, expectedBuf)
    ) {
      matched = true;
    }
  }
  return matched;
}

/**
 * Build a standard otpauth:// URI for authenticator apps / QR generation.
 *
 * @param {{ secret: string, email: string, issuer?: string }} params
 * @returns {string}
 */
export function buildOtpAuthUri({ secret, email, issuer = "AI Help Desk" }) {
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(email)}`;
  const qs = new URLSearchParams({
    secret,
    issuer,
    algorithm: "SHA1",
    digits: "6",
    period: "30",
  });
  return `otpauth://totp/${label}?${qs.toString()}`;
}

function normalizeRecoveryCode(code) {
  return String(code || "")
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "");
}

function hashRecoveryCode(normalizedCode) {
  return crypto.createHash("sha256").update(normalizedCode).digest("hex");
}

/**
 * Generate single-use backup recovery codes (`XXXX-XXXX`) and SHA-256 hashes.
 *
 * @param {number} [count=8]
 * @returns {{ plaintext: string[], hashes: string[] }}
 */
export function generateRecoveryCodes(count = 8) {
  const plaintext = [];
  const hashes = [];
  for (let i = 0; i < count; i += 1) {
    const raw = crypto.randomBytes(4).toString("hex").toUpperCase();
    const formatted = `${raw.slice(0, 4)}-${raw.slice(4, 8)}`;
    plaintext.push(formatted);
    hashes.push(hashRecoveryCode(raw));
  }
  return { plaintext, hashes };
}

/**
 * Verify a backup recovery code in constant time and consume it if matched.
 *
 * @param {string} candidate
 * @param {string[]} storedHashes
 * @returns {{ valid: boolean, remainingHashes: string[] }}
 */
export function verifyAndConsumeRecoveryCode(candidate, storedHashes) {
  const normalized = normalizeRecoveryCode(candidate);
  if (normalized.length < 6 || !Array.isArray(storedHashes) || storedHashes.length === 0) {
    return { valid: false, remainingHashes: Array.isArray(storedHashes) ? storedHashes : [] };
  }

  const candidateHashBuf = Buffer.from(hashRecoveryCode(normalized), "hex");
  let matchedIndex = -1;

  for (let i = 0; i < storedHashes.length; i += 1) {
    const stored = String(storedHashes[i] || "");
    if (!/^[a-f0-9]{64}$/i.test(stored)) continue;
    const storedBuf = Buffer.from(stored, "hex");
    if (
      storedBuf.length === candidateHashBuf.length &&
      crypto.timingSafeEqual(storedBuf, candidateHashBuf)
    ) {
      matchedIndex = i;
    }
  }

  if (matchedIndex === -1) {
    return { valid: false, remainingHashes: storedHashes };
  }

  const remainingHashes = storedHashes.filter((_, idx) => idx !== matchedIndex);
  return { valid: true, remainingHashes };
}
