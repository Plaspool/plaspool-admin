const MAGIC = new TextEncoder().encode('PSDB1');
const VERSION = 1;
const ALGORITHM = 'AES-256-GCM';
const WEB_CRYPTO_ALGORITHM = 'AES-GCM';
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const DEFAULT_MAX_FRAME_BYTES = 8 * 1024 * 1024;
const DEFAULT_MAX_FRAMES = 10_000;
const DEFAULT_MAX_CONTAINER_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_HEADER_BYTES = 64 * 1024;

export interface ArchiveInputFrame {
  type: string;
  data: Uint8Array;
}

export interface ArchiveFrame extends ArchiveInputFrame {
  index: number;
}

export interface DecodedArchive {
  archiveId: string;
  frames: ArchiveFrame[];
}

export interface EncodeArchiveOptions {
  archiveId: string;
  frames: ArchiveInputFrame[];
  key: Uint8Array;
  nonceFactory?: (index: number, type: string) => Uint8Array;
  maxFrameBytes?: number;
  maxFrames?: number;
  maxContainerBytes?: number;
}

export interface DecodeArchiveOptions {
  maxFrameBytes?: number;
  maxFrames?: number;
  maxContainerBytes?: number;
  maxHeaderBytes?: number;
}

interface ArchiveHeader {
  version: typeof VERSION;
  algorithm: typeof ALGORITHM;
  archiveId: string;
  frameCount: number;
  payloadHash: string;
}

/** Deterministic JSON for archive metadata. Database value tagging is deferred. */
export function canonicalJson(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('Archive JSON numbers must be finite');
    return JSON.stringify(value);
  }
  if (typeof value === 'bigint') {
    throw new Error('Archive bigint values require an explicit lossless tag; none is configured');
  }
  if (typeof value === 'undefined' || typeof value === 'function' || typeof value === 'symbol') {
    throw new Error(`Unsupported archive JSON value: ${typeof value}`);
  }
  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonicalJson(entry)).join(',')}]`;
  }
  if (typeof value === 'object') {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new Error('Archive JSON objects must be plain objects');
    }
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`;
  }
  throw new Error('Unsupported archive JSON value');
}

function u16(value: number): Uint8Array {
  const bytes = new Uint8Array(2);
  new DataView(bytes.buffer).setUint16(0, value, true);
  return bytes;
}

function u32(value: number): Uint8Array {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value, true);
  return bytes;
}

function readU16(view: DataView, offset: number): number {
  return view.getUint16(offset, true);
}

function readU32(view: DataView, offset: number): number {
  return view.getUint32(offset, true);
}

function concat(parts: readonly Uint8Array[]): Uint8Array {
  const length = parts.reduce((total, part) => total + part.byteLength, 0);
  const output = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    output.set(part, offset);
    offset += part.byteLength;
  }
  return output;
}

function arrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return Uint8Array.from(bytes).buffer;
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function sha256(bytes: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', arrayBuffer(bytes)));
}

function assertKey(key: Uint8Array): void {
  if (key.byteLength !== 32) throw new Error('Archive key must be exactly 32 bytes');
}

function assertArchiveId(archiveId: string): void {
  if (archiveId.length === 0 || archiveId.length > 128) {
    throw new Error('Archive ID must contain between 1 and 128 characters');
  }
}

function frameAad(archiveId: string, type: string, index: number, plaintextLength: number): Uint8Array {
  return concat([
    MAGIC,
    u32(VERSION),
    new TextEncoder().encode(archiveId),
    u32(new TextEncoder().encode(type).byteLength),
    new TextEncoder().encode(type),
    u32(index),
    u32(plaintextLength),
  ]);
}

function parseHeader(bytes: Uint8Array): ArchiveHeader {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new Error('Archive header is not valid JSON');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Archive header must be an object');
  }
  const header = value as Partial<ArchiveHeader>;
  if (
    header.version !== VERSION ||
    header.algorithm !== ALGORITHM ||
    typeof header.archiveId !== 'string' ||
    typeof header.frameCount !== 'number' ||
    !Number.isInteger(header.frameCount) ||
    header.frameCount < 0 ||
    typeof header.payloadHash !== 'string' ||
    !/^[0-9a-f]{64}$/.test(header.payloadHash)
  ) {
    throw new Error('Archive header is invalid or unsupported');
  }
  assertArchiveId(header.archiveId);
  return header as ArchiveHeader;
}

export async function encodeArchive(options: EncodeArchiveOptions): Promise<Uint8Array> {
  assertKey(options.key);
  assertArchiveId(options.archiveId);
  const maxFrameBytes = options.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES;
  const maxFrames = options.maxFrames ?? DEFAULT_MAX_FRAMES;
  const maxContainerBytes = options.maxContainerBytes ?? DEFAULT_MAX_CONTAINER_BYTES;
  if (options.frames.length > maxFrames) throw new Error('Archive frame count exceeds limit');

  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    arrayBuffer(options.key),
    WEB_CRYPTO_ALGORITHM,
    false,
    ['encrypt'],
  );
  const nonces = new Set<string>();
  const encodedFrames: Uint8Array[] = [];

  for (let index = 0; index < options.frames.length; index += 1) {
    const frame = options.frames[index];
    if (!frame || frame.type.length === 0) throw new Error('Archive frame type is required');
    if (frame.data.byteLength > maxFrameBytes) throw new Error('Archive frame exceeds plaintext limit');
    const type = new TextEncoder().encode(frame.type);
    if (type.byteLength > 0xffff) throw new Error('Archive frame type is too long');
    const nonce = options.nonceFactory?.(index, frame.type) ?? crypto.getRandomValues(new Uint8Array(NONCE_BYTES));
    if (nonce.byteLength !== NONCE_BYTES) throw new Error('Archive nonce must be exactly 12 bytes');
    const nonceId = hex(nonce);
    if (nonces.has(nonceId)) throw new Error('Archive nonce reuse is forbidden');
    nonces.add(nonceId);

    const ciphertext = new Uint8Array(
      await crypto.subtle.encrypt(
        {
          name: WEB_CRYPTO_ALGORITHM,
          iv: arrayBuffer(nonce),
          additionalData: arrayBuffer(frameAad(options.archiveId, frame.type, index, frame.data.byteLength)),
          tagLength: TAG_BYTES * 8,
        },
        cryptoKey,
        arrayBuffer(frame.data),
      ),
    );
    encodedFrames.push(
      concat([
        u16(type.byteLength),
        u32(index),
        u32(frame.data.byteLength),
        u32(ciphertext.byteLength),
        type,
        nonce,
        ciphertext,
      ]),
    );
  }

  const payload = concat(encodedFrames);
  const header: ArchiveHeader = {
    version: VERSION,
    algorithm: ALGORITHM,
    archiveId: options.archiveId,
    frameCount: encodedFrames.length,
    payloadHash: hex(await sha256(payload)),
  };
  const headerBytes = new TextEncoder().encode(canonicalJson(header));
  if (headerBytes.byteLength > DEFAULT_MAX_HEADER_BYTES) throw new Error('Archive header is too large');
  const container = concat([MAGIC, u32(headerBytes.byteLength), headerBytes, payload]);
  if (container.byteLength > maxContainerBytes) throw new Error('Archive container exceeds size limit');
  return container;
}

export async function decodeArchive(
  container: Uint8Array,
  key: Uint8Array,
  options: DecodeArchiveOptions = {},
): Promise<DecodedArchive> {
  assertKey(key);
  const maxFrameBytes = options.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES;
  const maxFrames = options.maxFrames ?? DEFAULT_MAX_FRAMES;
  const maxContainerBytes = options.maxContainerBytes ?? DEFAULT_MAX_CONTAINER_BYTES;
  const maxHeaderBytes = options.maxHeaderBytes ?? DEFAULT_MAX_HEADER_BYTES;
  if (container.byteLength < MAGIC.byteLength + 4) throw new Error('Archive container is truncated');
  if (container.byteLength > maxContainerBytes) throw new Error('Archive container exceeds size limit');
  if (!MAGIC.every((byte, index) => container[index] === byte)) throw new Error('Archive magic is invalid');

  const view = new DataView(container.buffer, container.byteOffset, container.byteLength);
  const headerLength = readU32(view, MAGIC.byteLength);
  if (headerLength === 0 || headerLength > maxHeaderBytes) throw new Error('Archive header length is invalid');
  const headerOffset = MAGIC.byteLength + 4;
  const payloadOffset = headerOffset + headerLength;
  if (payloadOffset > container.byteLength) throw new Error('Archive header is truncated');
  const header = parseHeader(container.slice(headerOffset, payloadOffset));
  if (header.frameCount > maxFrames) throw new Error('Archive frame count exceeds limit');

  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    arrayBuffer(key),
    WEB_CRYPTO_ALGORITHM,
    false,
    ['decrypt'],
  );
  const frames: ArchiveFrame[] = [];
  let offset = payloadOffset;

  for (let index = 0; index < header.frameCount; index += 1) {
    if (offset + 14 > container.byteLength) throw new Error('Archive frame header is truncated');
    const typeLength = readU16(view, offset);
    const frameIndex = readU32(view, offset + 2);
    const plaintextLength = readU32(view, offset + 6);
    const ciphertextLength = readU32(view, offset + 10);
    if (typeLength === 0) throw new Error('Archive frame type is empty');
    if (frameIndex !== index) throw new Error('Archive frame order is invalid');
    if (plaintextLength > maxFrameBytes) throw new Error('Archive frame exceeds plaintext limit');
    if (ciphertextLength < TAG_BYTES) throw new Error('Archive ciphertext is truncated');

    const typeOffset = offset + 14;
    const nonceOffset = typeOffset + typeLength;
    const ciphertextOffset = nonceOffset + NONCE_BYTES;
    const nextOffset = ciphertextOffset + ciphertextLength;
    if (nextOffset > container.byteLength) throw new Error('Archive frame is truncated');

    const type = new TextDecoder().decode(container.slice(typeOffset, nonceOffset));
    const nonce = container.slice(nonceOffset, ciphertextOffset);
    const ciphertext = container.slice(ciphertextOffset, nextOffset);
    const plaintext = new Uint8Array(
      await crypto.subtle.decrypt(
        {
          name: WEB_CRYPTO_ALGORITHM,
          iv: arrayBuffer(nonce),
          additionalData: arrayBuffer(frameAad(header.archiveId, type, index, plaintextLength)),
          tagLength: TAG_BYTES * 8,
        },
        cryptoKey,
        arrayBuffer(ciphertext),
      ),
    );
    if (plaintext.byteLength !== plaintextLength) throw new Error('Archive frame length is invalid');
    frames.push({ type, index, data: plaintext });
    offset = nextOffset;
  }

  if (offset !== container.byteLength) throw new Error('Archive contains trailing bytes');
  const payloadHash = hex(await sha256(container.slice(payloadOffset)));
  if (payloadHash !== header.payloadHash) throw new Error('Archive payload checksum is invalid');
  return { archiveId: header.archiveId, frames };
}
