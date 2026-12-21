import {
  createHash,
  createHmac,
  randomBytes,
  randomUUID,
  scrypt,
  scryptSync,
  timingSafeEqual,
} from 'node:crypto';

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const KEY_LEN = 32;

/**
 * P03: the accepted scrypt parameter band. A hash outside it is refused instead of being
 * handed to `scryptSync`, which throws `ERR_CRYPTO_INVALID_SCRYPT_PARAMS` (a masked 500 on
 * every later login) for an oversized cost and would otherwise lock the dashboard out.
 */
const SCRYPT_MIN_N = 1 << 14;
const SCRYPT_MAX_N = 1 << 20;
const SCRYPT_MIN_R = 1;
const SCRYPT_MAX_R = 32;
const SCRYPT_MIN_P = 1;
const SCRYPT_MAX_P = 32;
/**
 * Node's default scrypt `maxmem` is 32 MiB; a work factor above it cannot be verified on
 * this build (empirically `N=32768, r=8` already throws), so such a hash is malformed for
 * this deployment even though its shape looks valid.
 */
const SCRYPT_MAX_MEM_BYTES = 32 * 1024 * 1024;

/** Shape of every hash this project writes: `scrypt$N$r$p$salt$key` in base64url. */
const SCRYPT_HASH_RE = /^scrypt\$\d+\$\d+\$\d+\$[A-Za-z0-9_-]+\$[A-Za-z0-9_-]+$/;

function isPowerOfTwo(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0 && (value & (value - 1)) === 0;
}

/**
 * P03: true when `n`/`r`/`p` are inside the band this build can actually run — power-of-two
 * work factor in range, bounded block/parallelism factors and a memory cost below Node's
 * scrypt `maxmem`.
 */
function scryptParamsInBand(n: number, r: number, p: number): boolean {
  if (!isPowerOfTwo(n) || n < SCRYPT_MIN_N || n > SCRYPT_MAX_N) return false;
  if (!Number.isSafeInteger(r) || r < SCRYPT_MIN_R || r > SCRYPT_MAX_R) return false;
  if (!Number.isSafeInteger(p) || p < SCRYPT_MIN_P || p > SCRYPT_MAX_P) return false;
  // OpenSSL rejects N >= 2^(16*r) even when the working-memory estimate fits; accepting
  // such a hash during snapshot import would install a credential that can never verify.
  if (n >= 2 ** (16 * r)) return false;
  // The 128-byte-per-block formula scrypt itself uses to size its working memory.
  return 128 * n * r < SCRYPT_MAX_MEM_BYTES;
}

/**
 * P03: validates a stored password hash before it is persisted (snapshot import). A
 * `scrypt$16384$8$1$c2FsdA$` value would make `verifyPassword` accept every password and an
 * absurd `N` would make every login fail, so the format and the parameters are checked here
 * rather than at the next login attempt.
 */
export function isValidScryptHash(stored: string): boolean {
  return decodeScryptHash(stored) !== null;
}

interface DecodedScryptHash {
  n: number;
  r: number;
  p: number;
  salt: Buffer;
  key: Buffer;
}

/**
 * B-08: validate both the parameter band and the decoded payload. A syntactically
 * valid base64url fragment like `A` decodes to zero bytes; accepting that in a snapshot
 * produced a password hash nothing could ever verify.
 */
function decodeScryptHash(stored: string): DecodedScryptHash | null {
  if (!SCRYPT_HASH_RE.test(stored)) return null;
  const parts = stored.split('$');
  const n = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  if (!scryptParamsInBand(n, r, p)) return null;
  const saltRaw = parts[4]!;
  const keyRaw = parts[5]!;
  // Reject non-canonical encodings (trailing bits / invalid lengths) as well as empty
  // values. Hashes written by this project use a 16-byte salt and a 32-byte key.
  try {
    const salt = Buffer.from(saltRaw, 'base64url');
    const key = Buffer.from(keyRaw, 'base64url');
    if (saltRaw !== salt.toString('base64url') || keyRaw !== key.toString('base64url')) return null;
    if (salt.length < 16 || key.length < 32) return null;
    return { n, r, p, salt, key };
  } catch {
    return null;
  }
}

export function uuid(): string {
  return randomUUID();
}

export function randomHex(bytes: number): string {
  return randomBytes(bytes).toString('hex');
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/** Gateway API keys look like `okr-<32 hex chars>`. */
export function generateApiKey(): string {
  return `okr-${randomHex(16)}`;
}

export function hashApiKey(key: string): string {
  return sha256Hex(key.trim());
}

export function hashPassword(password: string): string {
  const salt = randomBytes(16);
  const derived = scryptSync(password, salt, KEY_LEN, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
  });
  return [
    'scrypt',
    SCRYPT_N,
    SCRYPT_R,
    SCRYPT_P,
    salt.toString('base64url'),
    derived.toString('base64url'),
  ].join('$');
}

export function verifyPassword(password: string, stored: string): boolean {
  const decoded = decodeScryptHash(stored);
  if (!decoded) return false;
  const { n, r, p, salt, key: expected } = decoded;
  let derived: Buffer;
  try {
    derived = scryptSync(password, salt, expected.length, { N: n, r, p });
  } catch {
    // Defence in depth: a parameter combination this band lets through but the runtime
    // still refuses means "not this password", never a 500 on the login route.
    return false;
  }
  if (derived.length !== expected.length) return false;
  return timingSafeEqual(derived, expected);
}

/**
 * I-01: asynchronous scrypt verification for request paths. It performs the same hash
 * decoding/validation and comparison as `verifyPassword` but runs in libuv's thread pool
 * instead of blocking the gateway event loop.
 */
export function verifyPasswordAsync(password: string, stored: string): Promise<boolean> {
  const decoded = decodeScryptHash(stored);
  if (!decoded) return Promise.resolve(false);
  const { n, r, p, salt, key: expected } = decoded;
  return new Promise((resolve) => {
    try {
      scrypt(password, salt, expected.length, { N: n, r, p }, (error, derived) => {
        if (error || derived.length !== expected.length) {
          resolve(false);
          return;
        }
        resolve(timingSafeEqual(derived, expected));
      });
    } catch {
      resolve(false);
    }
  });
}

export function hmacSign(secret: string, payload: string): string {
  return createHmac('sha256', secret).update(payload).digest('base64url');
}

export function safeEqual(a: string, b: string): boolean {
  // Hash both inputs to a fixed length before comparing so unequal lengths do not leak
  // through an early return (notably for the configurable /metrics bearer token).
  const digestA = createHash('sha256').update(a).digest();
  const digestB = createHash('sha256').update(b).digest();
  return timingSafeEqual(digestA, digestB);
}
