import { createCipheriv, createDecipheriv, pbkdf2Sync, randomBytes } from 'node:crypto';

/* GIGL encrypts instead of signing: base64 of salt(16) + iv(16) + AES-256-CBC. A body that opens is proof it knew the key. */
const keyFor = (secret: string, salt: Buffer): Buffer => pbkdf2Sync(secret, salt, 10_000, 32, 'sha1');

export function encryptGiglWebhook(payload: unknown, secret: string): string {
  const salt = randomBytes(16);
  const iv = randomBytes(16);
  const cipher = createCipheriv('aes-256-cbc', keyFor(secret, salt), iv);
  return Buffer.concat([salt, iv, cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()]).toString('base64');
}

export function openGiglWebhook(rawBody: Uint8Array, secret: string): Record<string, unknown> | null {
  try {
    const text = Buffer.from(rawBody).toString('utf8').trim().replace(/^"|"$/g, '');
    const bytes = Buffer.from(text, 'base64');
    if (bytes.length < 48 || bytes.length % 16 !== 0) return null;
    const decipher = createDecipheriv('aes-256-cbc', keyFor(secret, bytes.subarray(0, 16)), bytes.subarray(16, 32));
    const opened: unknown = JSON.parse(Buffer.concat([decipher.update(bytes.subarray(32)), decipher.final()]).toString('utf8'));
    return opened && typeof opened === 'object' && !Array.isArray(opened) ? (opened as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}
