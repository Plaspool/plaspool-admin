const MAGIC = new TextEncoder().encode('PSDB1');
const VERSION = 1;
const ALGORITHM = 'AES-256-GCM';
const WEB_CRYPTO_ALGORITHM = 'AES-GCM';
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const SEAL_BYTES = NONCE_BYTES + TAG_BYTES;
const DEFAULT_MAX_FRAME_BYTES = 8 * 1024 * 1024;
const DEFAULT_MAX_FRAMES = 10_000;
const DEFAULT_MAX_CONTAINER_BYTES = 16 * 1024 * 1024;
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

export interface CanonicalJsonOptions {
  maxDepth?: number;
  maxNodes?: number;
  maxStringBytes?: number;
}

export interface EncodeArchiveOptions {
  archiveId: string;
  frames: ArchiveInputFrame[];
  key: Uint8Array;
  nonceFactory?: (index: number, type: string) => Uint8Array;
  maxFrameBytes?: number;
  maxFrames?: number;
  maxContainerBytes?: number;
  maxHeaderBytes?: number;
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

function requireLimit(name: string, value: number, allowZero = false): void {
  if (!Number.isSafeInteger(value) || (allowZero ? value < 0 : value <= 0)) {
    throw new Error(`${name} must be a finite safe integer${allowZero ? ' >= 0' : ' > 0'}`);
  }
}

/** Deterministic, bounded JSON for archive metadata and canonical records. */
export function canonicalJson(value: unknown, options: CanonicalJsonOptions = {}): string {
  const maxDepth = options.maxDepth ?? 64;
  const maxNodes = options.maxNodes ?? 100_000;
  const maxStringBytes = options.maxStringBytes ?? 1024 * 1024;
  requireLimit('maxDepth', maxDepth, true);
  requireLimit('maxNodes', maxNodes);
  requireLimit('maxStringBytes', maxStringBytes);
  const encoder = new TextEncoder();
  const ancestors = new WeakSet<object>();
  let nodes = 0;

  function walk(entry: unknown, depth: number): string {
    nodes += 1;
    if (nodes > maxNodes) throw new Error('Archive JSON node count exceeds limit');
    if (depth > maxDepth) throw new Error('Archive JSON depth limit exceeded');
    if (entry === null) return 'null';
    if (typeof entry === 'string') {
      if (encoder.encode(entry).byteLength > maxStringBytes) {
        throw new Error('Archive JSON string length exceeds limit');
      }
      return JSON.stringify(entry);
    }
    if (typeof entry === 'boolean') return JSON.stringify(entry);
    if (typeof entry === 'number') {
      if (!Number.isFinite(entry)) throw new Error('Archive JSON numbers must be finite');
      return JSON.stringify(entry);
    }
    if (typeof entry === 'bigint') {
      throw new Error('Archive bigint values require an explicit lossless tag; none is configured');
    }
    if (typeof entry === 'undefined' || typeof entry === 'function' || typeof entry === 'symbol') {
      throw new Error(`Unsupported archive JSON value: ${typeof entry}`);
    }
    if (typeof entry !== 'object') throw new Error('Unsupported archive JSON value');
    if (ancestors.has(entry)) throw new Error('Archive JSON contains a circular reference');

    if (Array.isArray(entry)) {
      if (entry.length > maxNodes) throw new Error('Archive JSON array length exceeds limit');
      ancestors.add(entry);
      try {
        const values: string[] = [];
        for (let index = 0; index < entry.length; index += 1) {
          if (!Object.hasOwn(entry, index)) throw new Error('Archive JSON sparse arrays are not supported');
          values.push(walk(entry[index], depth + 1));
        }
        return `[${values.join(',')}]`;
      } finally {
        ancestors.delete(entry);
      }
    }

    const prototype = Object.getPrototypeOf(entry);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new Error('Archive JSON objects must be plain objects');
    }
    if (Object.getOwnPropertySymbols(entry).length > 0) {
      throw new Error('Archive JSON symbol-keyed properties are not supported');
    }
    const descriptors = Object.getOwnPropertyDescriptors(entry);
    for (const [key, descriptor] of Object.entries(descriptors)) {
      if (!descriptor.enumerable) throw new Error(`Archive JSON non-enumerable property is not supported: ${key}`);
      if ('get' in descriptor || 'set' in descriptor) {
        throw new Error('Archive JSON accessor properties are not supported');
      }
    }

    ancestors.add(entry);
    try {
      const record = entry as Record<string, unknown>;
      const keys = Object.keys(record).sort();
      return `{${keys.map((key) => `${JSON.stringify(key)}:${walk(record[key], depth + 1)}`).join(',')}}`;
    } finally {
      ancestors.delete(entry);
    }
  }

  return walk(value, 0);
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

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  if (bytes.buffer instanceof ArrayBuffer && bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength) {
    return bytes.buffer;
  }
  return bytes.slice().buffer;
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function sha256(bytes: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', toArrayBuffer(bytes)));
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
    new TextEncoder().encode(canonicalJson({ archiveId, type, index, plaintextLength })),
  ]);
}

function sealAad(headerBytes: Uint8Array, payloadLength: number): Uint8Array {
  return concat([MAGIC, u32(VERSION), u32(headerBytes.byteLength), headerBytes, u32(payloadLength)]);
}

function parseHeader(bytes: Uint8Array): ArchiveHeader {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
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

function validateArchiveOptions(
  maxFrameBytes: number,
  maxFrames: number,
  maxContainerBytes: number,
  maxHeaderBytes: number,
): void {
  requireLimit('maxFrameBytes', maxFrameBytes);
  requireLimit('maxFrames', maxFrames, true);
  requireLimit('maxContainerBytes', maxContainerBytes);
  requireLimit('maxHeaderBytes', maxHeaderBytes);
}

export async function encodeArchive(options: EncodeArchiveOptions): Promise<Uint8Array> {
  assertKey(options.key);
  assertArchiveId(options.archiveId);
  const maxFrameBytes = options.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES;
  const maxFrames = options.maxFrames ?? DEFAULT_MAX_FRAMES;
  const maxContainerBytes = options.maxContainerBytes ?? DEFAULT_MAX_CONTAINER_BYTES;
  const maxHeaderBytes = options.maxHeaderBytes ?? DEFAULT_MAX_HEADER_BYTES;
  validateArchiveOptions(maxFrameBytes, maxFrames, maxContainerBytes, maxHeaderBytes);
  if (options.frames.length > maxFrames) throw new Error('Archive frame count exceeds limit');

  const typeBytes: Uint8Array[] = [];
  let payloadLength = 0;
  for (const frame of options.frames) {
    if (!frame || frame.type.length === 0) throw new Error('Archive frame type is required');
    if (frame.data.byteLength > maxFrameBytes) throw new Error('Archive frame exceeds plaintext limit');
    const type = new TextEncoder().encode(frame.type);
    if (type.byteLength > 0xffff) throw new Error('Archive frame type is too long');
    typeBytes.push(type);
    payloadLength += 14 + type.byteLength + NONCE_BYTES + frame.data.byteLength + TAG_BYTES;
    if (!Number.isSafeInteger(payloadLength)) throw new Error('Archive payload length is invalid');
  }

  const placeholderHeader: ArchiveHeader = {
    version: VERSION,
    algorithm: ALGORITHM,
    archiveId: options.archiveId,
    frameCount: options.frames.length,
    payloadHash: '0'.repeat(64),
  };
  const placeholderBytes = new TextEncoder().encode(canonicalJson(placeholderHeader));
  if (placeholderBytes.byteLength > maxHeaderBytes) throw new Error('Archive header is too large');
  const headerBlockLength = placeholderBytes.byteLength + SEAL_BYTES;
  const containerLength = MAGIC.byteLength + 4 + headerBlockLength + payloadLength;
  if (containerLength > maxContainerBytes) throw new Error('Archive container exceeds size limit');

  const container = new Uint8Array(containerLength);
  const view = new DataView(container.buffer);
  container.set(MAGIC, 0);
  view.setUint32(MAGIC.byteLength, headerBlockLength, true);
  container.set(placeholderBytes, MAGIC.byteLength + 4);
  const payloadOffset = MAGIC.byteLength + 4 + headerBlockLength;

  const cryptoKey = await crypto.subtle.importKey('raw', toArrayBuffer(options.key), WEB_CRYPTO_ALGORITHM, false, ['encrypt']);
  const nonces = new Set<string>();
  let offset = payloadOffset;

  for (let index = 0; index < options.frames.length; index += 1) {
    const frame = options.frames[index];
    const type = typeBytes[index];
    if (!frame || !type) throw new Error('Archive frame is missing');
    const nonce = options.nonceFactory?.(index, frame.type) ?? crypto.getRandomValues(new Uint8Array(NONCE_BYTES));
    if (nonce.byteLength !== NONCE_BYTES) throw new Error('Archive nonce must be exactly 12 bytes');
    const nonceId = hex(nonce);
    if (nonces.has(nonceId)) throw new Error('Archive nonce reuse is forbidden');
    nonces.add(nonceId);

    const ciphertext = new Uint8Array(
      await crypto.subtle.encrypt(
        {
          name: WEB_CRYPTO_ALGORITHM,
          iv: toArrayBuffer(nonce),
          additionalData: toArrayBuffer(frameAad(options.archiveId, frame.type, index, frame.data.byteLength)),
          tagLength: TAG_BYTES * 8,
        },
        cryptoKey,
        toArrayBuffer(frame.data),
      ),
    );
    view.setUint16(offset, type.byteLength, true);
    view.setUint32(offset + 2, index, true);
    view.setUint32(offset + 6, frame.data.byteLength, true);
    view.setUint32(offset + 10, ciphertext.byteLength, true);
    container.set(type, offset + 14);
    container.set(nonce, offset + 14 + type.byteLength);
    container.set(ciphertext, offset + 14 + type.byteLength + NONCE_BYTES);
    offset += 14 + type.byteLength + NONCE_BYTES + ciphertext.byteLength;
  }

  const payloadHash = hex(await sha256(container.subarray(payloadOffset)));
  const header: ArchiveHeader = { ...placeholderHeader, payloadHash };
  const headerBytes = new TextEncoder().encode(canonicalJson(header));
  if (headerBytes.byteLength !== placeholderBytes.byteLength) throw new Error('Archive header length changed unexpectedly');
  container.set(headerBytes, MAGIC.byteLength + 4);

  const sealNonce = options.nonceFactory?.(options.frames.length, '__seal__') ?? crypto.getRandomValues(new Uint8Array(NONCE_BYTES));
  if (sealNonce.byteLength !== NONCE_BYTES) throw new Error('Archive seal nonce must be exactly 12 bytes');
  const sealNonceId = hex(sealNonce);
  if (nonces.has(sealNonceId)) throw new Error('Archive nonce reuse is forbidden');
  const sealCiphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      {
        name: WEB_CRYPTO_ALGORITHM,
        iv: toArrayBuffer(sealNonce),
        additionalData: toArrayBuffer(sealAad(headerBytes, payloadLength)),
        tagLength: TAG_BYTES * 8,
      },
      cryptoKey,
      new Uint8Array(),
    ),
  );
  container.set(sealNonce, MAGIC.byteLength + 4 + headerBytes.byteLength);
  container.set(sealCiphertext, MAGIC.byteLength + 4 + headerBytes.byteLength + NONCE_BYTES);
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
  validateArchiveOptions(maxFrameBytes, maxFrames, maxContainerBytes, maxHeaderBytes);
  if (container.byteLength < MAGIC.byteLength + 4) throw new Error('Archive container is truncated');
  if (container.byteLength > maxContainerBytes) throw new Error('Archive container exceeds size limit');
  if (!MAGIC.every((byte, index) => container[index] === byte)) throw new Error('Archive magic is invalid');

  const view = new DataView(container.buffer, container.byteOffset, container.byteLength);
  const headerBlockLength = readU32(view, MAGIC.byteLength);
  if (headerBlockLength <= SEAL_BYTES || headerBlockLength > maxHeaderBytes + SEAL_BYTES) {
    throw new Error('Archive header length is invalid');
  }
  const headerOffset = MAGIC.byteLength + 4;
  const headerJsonLength = headerBlockLength - SEAL_BYTES;
  const payloadOffset = headerOffset + headerBlockLength;
  if (payloadOffset > container.byteLength) throw new Error('Archive header is truncated');
  const headerBytes = container.slice(headerOffset, headerOffset + headerJsonLength);
  const sealNonce = container.slice(headerOffset + headerJsonLength, headerOffset + headerJsonLength + NONCE_BYTES);
  const sealCiphertext = container.slice(
    headerOffset + headerJsonLength + NONCE_BYTES,
    payloadOffset,
  );

  const cryptoKey = await crypto.subtle.importKey('raw', toArrayBuffer(key), WEB_CRYPTO_ALGORITHM, false, ['decrypt']);
  try {
    await crypto.subtle.decrypt(
      {
        name: WEB_CRYPTO_ALGORITHM,
        iv: toArrayBuffer(sealNonce),
        additionalData: toArrayBuffer(sealAad(headerBytes, container.byteLength - payloadOffset)),
        tagLength: TAG_BYTES * 8,
      },
      cryptoKey,
      toArrayBuffer(sealCiphertext),
    );
  } catch {
    throw new Error('Archive header authentication failed');
  }

  const header = parseHeader(headerBytes);
  if (header.frameCount > maxFrames) throw new Error('Archive frame count exceeds limit');
  const frames: ArchiveFrame[] = [];
  const nonces = new Set<string>();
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

    const nonce = container.slice(nonceOffset, ciphertextOffset);
    const nonceId = hex(nonce);
    if (nonces.has(nonceId)) throw new Error('Archive nonce reuse is forbidden');
    nonces.add(nonceId);
    const type = new TextDecoder('utf-8', { fatal: true }).decode(container.slice(typeOffset, nonceOffset));
    const ciphertext = container.slice(ciphertextOffset, nextOffset);
    const plaintext = new Uint8Array(
      await crypto.subtle.decrypt(
        {
          name: WEB_CRYPTO_ALGORITHM,
          iv: toArrayBuffer(nonce),
          additionalData: toArrayBuffer(frameAad(header.archiveId, type, index, plaintextLength)),
          tagLength: TAG_BYTES * 8,
        },
        cryptoKey,
        toArrayBuffer(ciphertext),
      ),
    );
    if (plaintext.byteLength !== plaintextLength) throw new Error('Archive frame length is invalid');
    frames.push({ type, index, data: plaintext });
    offset = nextOffset;
  }

  if (offset !== container.byteLength) throw new Error('Archive contains trailing bytes');
  const payloadHash = hex(await sha256(container.subarray(payloadOffset)));
  if (payloadHash !== header.payloadHash) throw new Error('Archive payload checksum is invalid');
  return { archiveId: header.archiveId, frames };
}
