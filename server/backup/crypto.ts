import { scryptAsync } from '@noble/hashes/scrypt.js';
import { canonicalJson } from './archive';

export const DEFAULT_SCRYPT_PROFILE = { N: 32_768, r: 8, p: 1, dkLen: 32 } as const;

export interface ScryptProfile {
  N: number;
  r: number;
  p: number;
  dkLen: number;
}

export interface PassphraseEnvelope {
  version: 1;
  kdf: 'scrypt';
  archiveId: string;
  profile: ScryptProfile;
  salt: Uint8Array;
  nonce: Uint8Array;
  wrappedMasterKey: Uint8Array;
}

export interface SerializedPassphraseEnvelope {
  version: 1;
  kdf: 'scrypt';
  archiveId: string;
  profile: ScryptProfile;
  salt: string;
  nonce: string;
  wrappedMasterKey: string;
}

export interface CreatedPassphraseEnvelope {
  masterKey: Uint8Array;
  envelope: PassphraseEnvelope;
}

export interface CreatePassphraseEnvelopeOptions {
  archiveId?: string;
  profile?: ScryptProfile;
  salt?: Uint8Array;
  nonce?: Uint8Array;
  masterKey?: Uint8Array;
}

function normalizePassphrase(passphrase: string): string {
  if (typeof passphrase !== 'string' || passphrase.trim().length < 14 || passphrase.length > 256) {
    throw new Error('Archive passphrase must contain at least 14 non-blank characters and at most 256 characters');
  }
  const normalized = passphrase.normalize('NFKC');
  if (/^(.)\1+$/.test(normalized)) throw new Error('Archive passphrase is too weak');
  return normalized;
}

function validateProfile(profile: ScryptProfile): void {
  if (
    !Number.isSafeInteger(profile.N) ||
    profile.N < 2 ||
    (profile.N & (profile.N - 1)) !== 0 ||
    profile.N > 2 ** 20 ||
    !Number.isSafeInteger(profile.r) ||
    profile.r <= 0 ||
    profile.r > 32 ||
    !Number.isSafeInteger(profile.p) ||
    profile.p <= 0 ||
    profile.p > 16 ||
    profile.dkLen !== 32
  ) {
    throw new Error('Archive scrypt profile is invalid');
  }
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  if (bytes.buffer instanceof ArrayBuffer && bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength) {
    return bytes.buffer;
  }
  return bytes.slice().buffer;
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function fromHex(value: string, expectedLength?: number): Uint8Array {
  if (!/^(?:[0-9a-f]{2})*$/.test(value) || (expectedLength !== undefined && value.length !== expectedLength * 2)) {
    throw new Error('Archive envelope contains invalid hex data');
  }
  return Uint8Array.from(value.match(/.{2}/g) ?? [], (pair) => Number.parseInt(pair, 16));
}

function assertArchiveId(archiveId: string): void {
  if (typeof archiveId !== 'string' || archiveId.length > 128) throw new Error('Archive identity is invalid');
}

async function deriveKek(passphrase: string, envelope: PassphraseEnvelope): Promise<Uint8Array> {
  return scryptAsync(normalizePassphrase(passphrase), envelope.salt, {
    N: envelope.profile.N,
    r: envelope.profile.r,
    p: envelope.profile.p,
    dkLen: 32,
    maxmem: 256 * 1024 * 1024,
    asyncTick: 5,
  });
}

async function deriveSubKey(masterKey: Uint8Array, label: string, archiveId: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey('raw', toArrayBuffer(masterKey), 'HKDF', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: new TextEncoder().encode(archiveId),
      info: new TextEncoder().encode(`plaspool/archive/v1/${label}`),
    },
    key,
    256,
  );
  return new Uint8Array(bits);
}

export async function deriveArchiveKey(masterKey: Uint8Array, archiveId: string): Promise<Uint8Array> {
  if (masterKey.byteLength !== 32) throw new Error('Archive master key must be exactly 32 bytes');
  return deriveSubKey(masterKey, 'payload', archiveId);
}

export async function deriveSecretKey(masterKey: Uint8Array, archiveId: string): Promise<Uint8Array> {
  if (masterKey.byteLength !== 32) throw new Error('Archive master key must be exactly 32 bytes');
  return deriveSubKey(masterKey, 'secrets', archiveId);
}

export async function createPassphraseEnvelope(
  passphrase: string,
  options: CreatePassphraseEnvelopeOptions = {},
): Promise<CreatedPassphraseEnvelope> {
  const profile = { ...(options.profile ?? DEFAULT_SCRYPT_PROFILE) };
  validateProfile(profile);
  const archiveId = options.archiveId ?? '';
  assertArchiveId(archiveId);
  const salt = options.salt ?? crypto.getRandomValues(new Uint8Array(16));
  const nonce = options.nonce ?? crypto.getRandomValues(new Uint8Array(12));
  const masterKey = options.masterKey ?? crypto.getRandomValues(new Uint8Array(32));
  if (salt.byteLength !== 16 || nonce.byteLength !== 12 || masterKey.byteLength !== 32) {
    throw new Error('Archive envelope key material has invalid length');
  }
  const envelope: PassphraseEnvelope = {
    version: 1,
    kdf: 'scrypt',
    archiveId,
    profile,
    salt,
    nonce,
    wrappedMasterKey: new Uint8Array(),
  };
  const kek = await deriveKek(passphrase, envelope);
  const cryptoKey = await crypto.subtle.importKey('raw', toArrayBuffer(kek), 'AES-GCM', false, ['encrypt']);
  const aad = new TextEncoder().encode(
    canonicalJson({ version: 1, kdf: 'scrypt', archiveId, profile, salt: hex(salt) }),
  );
  envelope.wrappedMasterKey = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: toArrayBuffer(nonce), additionalData: aad, tagLength: 128 },
      cryptoKey,
      toArrayBuffer(masterKey),
    ),
  );
  return { masterKey, envelope };
}

export async function unwrapPassphraseEnvelope(
  passphrase: string,
  envelope: PassphraseEnvelope,
): Promise<{ masterKey: Uint8Array }> {
  if (envelope.version !== 1 || envelope.kdf !== 'scrypt') {
    throw new Error('Archive envelope version or KDF is unsupported');
  }
  validateProfile(envelope.profile);
  assertArchiveId(envelope.archiveId);
  if (envelope.salt.byteLength !== 16 || envelope.nonce.byteLength !== 12 || envelope.wrappedMasterKey.byteLength !== 48) {
    throw new Error('Archive envelope key material has invalid length');
  }
  const kek = await deriveKek(passphrase, envelope);
  const cryptoKey = await crypto.subtle.importKey('raw', toArrayBuffer(kek), 'AES-GCM', false, ['decrypt']);
  const aad = new TextEncoder().encode(
    canonicalJson({
      version: envelope.version,
      kdf: envelope.kdf,
      archiveId: envelope.archiveId,
      profile: envelope.profile,
      salt: hex(envelope.salt),
    }),
  );
  let masterKey: Uint8Array;
  try {
    masterKey = new Uint8Array(
      await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: toArrayBuffer(envelope.nonce), additionalData: aad, tagLength: 128 },
        cryptoKey,
        toArrayBuffer(envelope.wrappedMasterKey),
      ),
    );
  } catch {
    throw new Error('Archive passphrase or envelope authentication failed');
  }
  return { masterKey };
}

export function encodePassphraseEnvelope(envelope: PassphraseEnvelope): SerializedPassphraseEnvelope {
  return {
    version: envelope.version,
    kdf: envelope.kdf,
    archiveId: envelope.archiveId,
    profile: { ...envelope.profile },
    salt: hex(envelope.salt),
    nonce: hex(envelope.nonce),
    wrappedMasterKey: hex(envelope.wrappedMasterKey),
  };
}

export function decodePassphraseEnvelope(value: unknown): PassphraseEnvelope {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Archive envelope must be an object');
  }
  const envelope = value as Partial<SerializedPassphraseEnvelope>;
  if (envelope.version !== 1) throw new Error('Archive envelope version is unsupported');
  if (envelope.kdf !== 'scrypt') throw new Error('Archive envelope KDF is unsupported');
  if (typeof envelope.archiveId !== 'string') throw new Error('Archive envelope identity is missing');
  if (!envelope.profile || typeof envelope.profile !== 'object') throw new Error('Archive envelope profile is missing');
  if (typeof envelope.salt !== 'string' || typeof envelope.nonce !== 'string' || typeof envelope.wrappedMasterKey !== 'string') {
    throw new Error('Archive envelope key material is missing');
  }
  const decoded: PassphraseEnvelope = {
    version: 1,
    kdf: 'scrypt',
    archiveId: envelope.archiveId,
    profile: { ...envelope.profile },
    salt: fromHex(envelope.salt, 16),
    nonce: fromHex(envelope.nonce, 12),
    wrappedMasterKey: fromHex(envelope.wrappedMasterKey, 48),
  };
  validateProfile(decoded.profile);
  return decoded;
}
