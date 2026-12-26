// Passwords, one-time codes and secret storage for tax numbers. Only Node's own crypto library.
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, scrypt, scryptSync, timingSafeEqual } from "node:crypto";

export const sha256 = (x: string | Buffer): string => createHash("sha256").update(x).digest("hex");
export function hashPassword(p: string): string { const salt = randomBytes(16); return `${salt.toString("hex")}:${scryptSync(p, salt, 32, { N: 2 ** 15, r: 8, p: 1, maxmem: 2 ** 26 }).toString("hex")}`; }
/** This is slow on purpose, so it runs beside other work and does not hold it up. */
export async function passwordOk(p: string, stored: string): Promise<boolean> {
  const [salt, want] = stored.split(":") as [string, string];
  const got = await new Promise<Buffer>((yes, no) => { scrypt(p, Buffer.from(salt, "hex"), 32, { N: 2 ** 15, r: 8, p: 1, maxmem: 2 ** 26 }, (e, k) => { if (e) no(e); else yes(k); }); });
  return timingSafeEqual(got, Buffer.from(want, "hex"));
}

const ABC = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
export const newTotpSecret = (): string => [...randomBytes(32)].map((b) => ABC[b % 32]).join("");
/** The six-digit code that a phone app shows (RFC 6238). */
export function totp(secret: string, at: number): string {
  let bits = ""; for (const ch of secret) bits += ABC.indexOf(ch).toString(2).padStart(5, "0");
  const key = Buffer.from(bits.match(/.{8}/g)!.map((b) => parseInt(b, 2))), n = Buffer.alloc(8);
  n.writeBigUInt64BE(BigInt(Math.floor(at / 30_000)));
  const h = createHmac("sha1", key).update(n).digest(), o = h[19]! & 15;
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1_000_000).padStart(6, "0");
}
/** The code now, or the one just before or after it. Gives back the time step, so that a code can be used only once. */
export function totpStep(secret: string, code: string, now = Date.now()): number | null {
  for (const d of [0, -1, 1]) { const at = now + d * 30_000, want = Buffer.from(totp(secret, at)), got = Buffer.from(code); if (want.length === got.length && timingSafeEqual(want, got)) return Math.floor(at / 30_000); }
  return null;
}

function key(): Buffer {
  const k = process.env["CB_SECRET_KEY"] ?? "";
  if (!/^[0-9a-f]{64}$/.test(k)) throw new Error("CB_SECRET_KEY must be 64 hex letters");
  return Buffer.from(k, "hex");
}
export function hide(text: string): string {
  const iv = randomBytes(12), c = createCipheriv("aes-256-gcm", key(), iv), body = Buffer.concat([c.update(text, "utf8"), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]).toString("base64");
}
/** A keyed fingerprint, so that two records with the same secret can be matched without reading it. */
export function fingerprint(text: string): string {
  return createHmac("sha256", key()).update(text).digest("hex");
}
export function show(hidden: string): string {
  const b = Buffer.from(hidden, "base64"), d = createDecipheriv("aes-256-gcm", key(), b.subarray(0, 12));
  d.setAuthTag(b.subarray(12, 28));
  return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString("utf8");
}
