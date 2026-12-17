// Argon2id with Node's built-in crypto.argon2 (#34), stored as a PHC string:
// $argon2id$v=19$m=<KiB>,t=<passes>,p=<lanes>$<salt>$<hash>
import { argon2, randomBytes, timingSafeEqual } from "node:crypto";
import type { Argon2Params } from "../config.ts";

const SALT_BYTES = 16;

function derive(password: string, salt: Buffer, p: Argon2Params): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    argon2(
      "argon2id",
      {
        message: password,
        nonce: salt,
        memory: p.memoryKiB,
        passes: p.passes,
        parallelism: p.parallelism,
        tagLength: p.tagLength,
      },
      (err, key) => (err ? reject(err) : resolve(key)),
    );
  });
}

export async function hashPassword(password: string, params: Argon2Params): Promise<string> {
  const salt = randomBytes(SALT_BYTES);
  const hash = await derive(password, salt, params);
  return `$argon2id$v=19$m=${params.memoryKiB},t=${params.passes},p=${params.parallelism}$${b64(salt)}$${b64(hash)}`;
}

interface Parsed {
  params: Argon2Params;
  salt: Buffer;
  hash: Buffer;
}

function parse(encoded: string): Parsed | null {
  const m = /^\$argon2id\$v=19\$m=(\d+),t=(\d+),p=(\d+)\$([A-Za-z0-9+/]+)\$([A-Za-z0-9+/]+)$/.exec(encoded);
  if (!m) return null;
  const hash = Buffer.from(m[5]!, "base64");
  return {
    params: { memoryKiB: Number(m[1]), passes: Number(m[2]), parallelism: Number(m[3]), tagLength: hash.length },
    salt: Buffer.from(m[4]!, "base64"),
    hash,
  };
}

/** Constant-time comparison against a stored PHC string. A malformed hash never verifies. */
export async function verifyPassword(password: string, encoded: string): Promise<boolean> {
  const parsed = parse(encoded);
  if (!parsed) return false;
  const candidate = await derive(password, parsed.salt, parsed.params);
  return candidate.length === parsed.hash.length && timingSafeEqual(candidate, parsed.hash);
}

/** True when the stored hash is weaker than the current parameters and should be replaced at the next sign-in. */
export function needsRehash(encoded: string, current: Argon2Params): boolean {
  const parsed = parse(encoded);
  if (!parsed) return true;
  const p = parsed.params;
  return p.memoryKiB < current.memoryKiB || p.passes < current.passes || p.tagLength < current.tagLength;
}

function b64(buf: Buffer): string {
  return buf.toString("base64").replace(/=+$/, "");
}
