import { randomBytes, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto';
const SCRYPT_N = 16_384 satisfies number;
const SCRYPT_R = 8 satisfies number;
const SCRYPT_P = 1 satisfies number;
const KEY_LENGTH = 64 satisfies number;
const MAX_MEMORY: number = 64 * 1024 * 1024;

export const MIN_PASSWORD_LENGTH = 12 satisfies number;
export const MAX_PASSWORD_LENGTH = 256 satisfies number;
export const MIN_USERNAME_LENGTH = 3 satisfies number;
export const MAX_USERNAME_LENGTH = 32 satisfies number;
export const USERNAME_PATTERN = '^[a-z0-9][a-z0-9_.-]{2,31}$' satisfies string;

const USERNAME_REGEX: RegExp = new RegExp(USERNAME_PATTERN);

export function normalizeUsername(value: string): string {
  return value.trim().toLowerCase();
}

export function isValidUsername(value: string): boolean {
  return USERNAME_REGEX.test(normalizeUsername(value));
}

export function isValidPassword(value: string): boolean {
  return value.length >= MIN_PASSWORD_LENGTH && value.length <= MAX_PASSWORD_LENGTH;
}

async function derive(
  password: string,
  salt: Buffer,
  n = SCRYPT_N,
  r = SCRYPT_R,
  p = SCRYPT_P,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scryptCallback(password, salt, KEY_LENGTH, { N: n, r, p, maxmem: MAX_MEMORY }, (error, derived) => {
      if (error) reject(error);
      else resolve(derived);
    });
  });
}

export async function hashPassword(password: string): Promise<string> {
  if (!isValidPassword(password)) throw new Error('Password length is invalid');
  const salt: NonSharedBuffer = randomBytes(16);
  const derived: Buffer<ArrayBufferLike> = await derive(password, salt);
  return [
    'scrypt',
    SCRYPT_N,
    SCRYPT_R,
    SCRYPT_P,
    salt.toString('base64url'),
    derived.toString('base64url'),
  ].join('$');
}

export async function verifyPassword(password: string, encoded: string): Promise<boolean> {
  const [algorithm, rawN, rawR, rawP, salt64, hash64, ...extra]: string[] = encoded.split('$');
  if (algorithm !== 'scrypt' || !rawN || !rawR || !rawP || !salt64 || !hash64 || extra.length > 0)
    return false;
  const n: number = Number(rawN);
  const r: number = Number(rawR);
  const p: number = Number(rawP);
  if (n !== SCRYPT_N || r !== SCRYPT_R || p !== SCRYPT_P) return false;
  try {
    const salt: Buffer<ArrayBuffer> = Buffer.from(salt64, 'base64url');
    const expected: Buffer<ArrayBuffer> = Buffer.from(hash64, 'base64url');
    if (
      salt.toString('base64url') !== salt64 ||
      expected.toString('base64url') !== hash64 ||
      expected.length !== KEY_LENGTH
    ) {
      return false;
    }
    const actual: Buffer<ArrayBufferLike> = await derive(password, salt, n, r, p);
    return timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}
