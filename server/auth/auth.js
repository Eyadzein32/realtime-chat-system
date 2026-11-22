/**
 * server/auth/auth.js — Password hashing and session tokens.
 *
 * Passwords are never stored in plain text. We store scrypt(password, salt):
 * a deliberately slow key-derivation function with a random per-user salt,
 * so two users with the same password get different hashes.
 */
import { scryptSync, randomBytes, timingSafeEqual } from 'node:crypto';

export function hashPassword(password, salt = randomBytes(16).toString('hex')) {
  const hash = scryptSync(password, salt, 32).toString('hex');
  return { hash, salt };
}

export function verifyPassword(password, salt, expectedHash) {
  const { hash } = hashPassword(password, salt);
  // timingSafeEqual: comparison time does not leak how many characters matched.
  return timingSafeEqual(Buffer.from(hash, 'hex'), Buffer.from(expectedHash, 'hex'));
}

/** Random 256-bit token, given to the client after login and used for RESUME. */
export function newToken() {
  return randomBytes(32).toString('hex');
}
