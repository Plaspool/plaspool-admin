import { sha256 } from '@noble/hashes/sha2.js';
import { canonicalJson } from './archive';

const MAGIC = new TextEncoder().encode('PSDB2');
const VERSION = 2;
const ALGORITHM = 'AES-256-GCM';
const WEB_CRYPTO_ALGORITHM = 'AES-GCM';
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const END_TYPE = '__end__';
const SEAL_TYPE = '__seal__';
const DEFAULT_MAX_FRAME_BYTES = 8 * 1024 * 1024;
const DEFAULT_MAX_FRAMES = 10_000;
const DEFAULT_MAX_ARCHIVE_BYTES = 1024 * 1024 * 1024;
const DEFAULT_MAX_HEADER_BYTES = 64 * 1024;

export interface ArchiveInputFrame {
  type: string;
  data: Uint8Array;
}

export interface ArchiveFrame extends ArchiveInputFrame {
  index: number;
}

export interface StreamingArchiveSummary {
  archiveId: string;
  frameCount: number;
  payloadBytes: number;
  plaintextBytes: number;
  payloadHash: string;
}

export interface ArchiveSink {
  write(bytes: Uint8Array): Promise<void>;
  close(): Promise<unknown>;
  abort?(): Promise<void>;
}

export interface ArchiveSource {
  read(length: number): Promise<Uint8Array | null>;
  close?(): Promise<void>;
}

export interface ArchiveWriter {
  writeFrame(type: string, data: Uint8Array): Promise<void>;
  close(): Promise<StreamingArchiveSummary>;
  abort(): Promise<void>;
}

export interface DecodedStreamingArchive {
  archiveId: string;
  frames: ArchiveFrame[];
  summary: StreamingArchiveSummary;
}

export interface CreateArchiveWriterOptions {
  archiveId: string;
  key: Uint8Array;
  sink: ArchiveSink;
  nonceFactory?: (index: number, type: string) => Uint8Array;
  maxFrameBytes?: number;
  maxFrames?: number;
  maxArchiveBytes?: number;
  maxHeaderBytes?: number;
}

export interface ReadArchiveOptions {
  key: Uint8Array;
  maxFrameBytes?: number;
  maxFrames?: number;
  maxArchiveBytes?: number;
  maxHeaderBytes?: number;
}

interface StreamingHeader {
  version: typeof VERSION;
  algorithm: typeof ALGORITHM;
  archiveId: string;
}

function requireLimit(name: string, value: number, allowZero = false): void {
  if (!Number.isSafeInteger(value) || (allowZero ? value < 0 : value <= 0)) {
    throw new Error(`${name} must be a finite safe integer${allowZero ? ' >= 0' : ' > 0'}`);
  }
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

function u64(value: number): Uint8Array {
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setBigUint64(0, BigInt(value), true);
  return bytes;
}

function readU32(view: DataView, offset: number): number {
  return view.getUint32(offset, true);
}

function readU16(view: DataView, offset: number): number {
  return view.getUint16(offset, true);
}

function concat(parts: readonly Uint8Array[]): Uint8Array {
  const output = new Uint8Array(parts.reduce((total, part) => total + part.byteLength, 0));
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

function assertKey(key: Uint8Array): void {
  if (key.byteLength !== 32) throw new Error('Archive key must be exactly 32 bytes');
}

function frameAad(archiveId: string, type: string, index: number, plaintextLength: number): Uint8Array {
  return concat([
    MAGIC,
    u32(VERSION),
    new TextEncoder().encode(canonicalJson({ archiveId, type, index, plaintextLength })),
  ]);
}

function sealAad(headerBytes: Uint8Array, payloadBytes: number): Uint8Array {
  return concat([MAGIC, u32(VERSION), u32(headerBytes.byteLength), headerBytes, u64(payloadBytes)]);
}

function parseHeader(bytes: Uint8Array): StreamingHeader {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new Error('Streaming archive header is not valid JSON');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Streaming archive header must be an object');
  }
  const header = value as Partial<StreamingHeader>;
  if (
    header.version !== VERSION ||
    header.algorithm !== ALGORITHM ||
    typeof header.archiveId !== 'string' ||
    header.archiveId.length === 0 ||
    header.archiveId.length > 128
  ) {
    throw new Error('Streaming archive header is invalid or unsupported');
  }
  return header as StreamingHeader;
}

function parseSummary(bytes: Uint8Array): StreamingArchiveSummary {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new Error('Streaming archive end seal is not valid JSON');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Streaming archive end seal must be an object');
  }
  const summary = value as Partial<StreamingArchiveSummary>;
  if (
    typeof summary.archiveId !== 'string' ||
    summary.archiveId.length === 0 ||
    summary.archiveId.length > 128 ||
    typeof summary.frameCount !== 'number' ||
    !Number.isSafeInteger(summary.frameCount) ||
    summary.frameCount < 0 ||
    typeof summary.payloadBytes !== 'number' ||
    !Number.isSafeInteger(summary.payloadBytes) ||
    summary.payloadBytes < 0 ||
    typeof summary.plaintextBytes !== 'number' ||
    !Number.isSafeInteger(summary.plaintextBytes) ||
    summary.plaintextBytes < 0 ||
    typeof summary.payloadHash !== 'string' ||
    !/^[0-9a-f]{64}$/.test(summary.payloadHash)
  ) {
    throw new Error('Streaming archive end seal is invalid');
  }
  return summary as StreamingArchiveSummary;
}

export async function createArchiveWriter(
  options: CreateArchiveWriterOptions,
): Promise<ArchiveWriter> {
  assertKey(options.key);
  const maxFrameBytes = options.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES;
  const maxFrames = options.maxFrames ?? DEFAULT_MAX_FRAMES;
  const maxArchiveBytes = options.maxArchiveBytes ?? DEFAULT_MAX_ARCHIVE_BYTES;
  const maxHeaderBytes = options.maxHeaderBytes ?? DEFAULT_MAX_HEADER_BYTES;
  requireLimit('maxFrameBytes', maxFrameBytes);
  requireLimit('maxFrames', maxFrames, true);
  requireLimit('maxArchiveBytes', maxArchiveBytes);
  requireLimit('maxHeaderBytes', maxHeaderBytes);
  if (options.archiveId.length === 0 || options.archiveId.length > 128) {
    throw new Error('Archive ID must contain between 1 and 128 characters');
  }

  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    toArrayBuffer(options.key),
    WEB_CRYPTO_ALGORITHM,
    false,
    ['encrypt'],
  );
  const header: StreamingHeader = { version: VERSION, algorithm: ALGORITHM, archiveId: options.archiveId };
  const headerBytes = new TextEncoder().encode(canonicalJson(header));
  if (headerBytes.byteLength > maxHeaderBytes) throw new Error('Streaming archive header is too large');
  await options.sink.write(concat([MAGIC, u32(headerBytes.byteLength), headerBytes]));

  const hash = sha256.create();
  const nonces = new Set<string>();
  let frameCount = 0;
  let payloadBytes = 0;
  let plaintextBytes = 0;
  let closed = false;

  async function writeFrame(type: string, data: Uint8Array, allowReserved = false): Promise<void> {
    if (closed) throw new Error('Streaming archive writer is closed');
    if (type.length === 0 || (!allowReserved && (type === END_TYPE || type === SEAL_TYPE))) throw new Error('Streaming archive frame type is invalid');
    if (frameCount >= maxFrames) throw new Error('Streaming archive frame count exceeds limit');
    if (data.byteLength > maxFrameBytes) throw new Error('Streaming archive frame exceeds plaintext limit');
    const typeBytes = new TextEncoder().encode(type);
    if (typeBytes.byteLength > 0xffff) throw new Error('Streaming archive frame type is too long');
    const nonce = options.nonceFactory?.(frameCount, type) ?? crypto.getRandomValues(new Uint8Array(NONCE_BYTES));
    if (nonce.byteLength !== NONCE_BYTES) throw new Error('Streaming archive nonce must be exactly 12 bytes');
    const nonceId = hex(nonce);
    if (nonces.has(nonceId)) throw new Error('Streaming archive nonce reuse is forbidden');
    nonces.add(nonceId);

    const ciphertext = new Uint8Array(
      await crypto.subtle.encrypt(
        {
          name: WEB_CRYPTO_ALGORITHM,
          iv: toArrayBuffer(nonce),
          additionalData: toArrayBuffer(frameAad(options.archiveId, type, frameCount, data.byteLength)),
          tagLength: TAG_BYTES * 8,
        },
        cryptoKey,
        toArrayBuffer(data),
      ),
    );
    const frame = concat([
      u16(typeBytes.byteLength),
      u32(frameCount),
      u32(data.byteLength),
      u32(ciphertext.byteLength),
      typeBytes,
      nonce,
      ciphertext,
    ]);
    payloadBytes += frame.byteLength;
    plaintextBytes += data.byteLength;
    if (payloadBytes > maxArchiveBytes) throw new Error('Streaming archive exceeds size limit');
    hash.update(frame);
    await options.sink.write(frame);
    frameCount += 1;
  }

  async function close(): Promise<StreamingArchiveSummary> {
    if (closed) throw new Error('Streaming archive writer is closed');
    await writeFrame(END_TYPE, new Uint8Array(), true);
    const summary: StreamingArchiveSummary = {
      archiveId: options.archiveId,
      frameCount,
      payloadBytes,
      plaintextBytes,
      payloadHash: hex(hash.digest()),
    };
    const summaryBytes = new TextEncoder().encode(canonicalJson(summary));
    const sealNonce = options.nonceFactory?.(frameCount, SEAL_TYPE) ?? crypto.getRandomValues(new Uint8Array(NONCE_BYTES));
    if (sealNonce.byteLength !== NONCE_BYTES) throw new Error('Streaming archive seal nonce must be exactly 12 bytes');
    const sealNonceId = hex(sealNonce);
    if (nonces.has(sealNonceId)) throw new Error('Streaming archive nonce reuse is forbidden');
    const sealCiphertext = new Uint8Array(
      await crypto.subtle.encrypt(
        {
          name: WEB_CRYPTO_ALGORITHM,
          iv: toArrayBuffer(sealNonce),
          additionalData: toArrayBuffer(sealAad(headerBytes, payloadBytes)),
          tagLength: TAG_BYTES * 8,
        },
        cryptoKey,
        toArrayBuffer(summaryBytes),
      ),
    );
    await options.sink.write(concat([u32(summaryBytes.byteLength), sealNonce, sealCiphertext]));
    closed = true;
    await options.sink.close();
    return summary;
  }

  async function abort(): Promise<void> {
    if (closed) return;
    closed = true;
    if (options.sink.abort) await options.sink.abort();
    else await options.sink.close();
  }

  return { writeFrame, close, abort };
}

async function readExact(source: ArchiveSource, length: number): Promise<Uint8Array> {
  const output = new Uint8Array(length);
  let offset = 0;
  while (offset < length) {
    const chunk = await source.read(length - offset);
    if (!chunk || chunk.byteLength === 0) throw new Error('Streaming archive is truncated');
    if (chunk.byteLength > length - offset) throw new Error('Archive source returned too many bytes');
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}

export async function* iterateArchive(
  source: ArchiveSource,
  keyOrOptions: Uint8Array | ReadArchiveOptions,
): AsyncGenerator<ArchiveFrame, StreamingArchiveSummary> {
  const options: ReadArchiveOptions = keyOrOptions instanceof Uint8Array ? { key: keyOrOptions } : keyOrOptions;
  assertKey(options.key);
  const maxFrameBytes = options.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES;
  const maxFrames = options.maxFrames ?? DEFAULT_MAX_FRAMES;
  const maxArchiveBytes = options.maxArchiveBytes ?? DEFAULT_MAX_ARCHIVE_BYTES;
  const maxHeaderBytes = options.maxHeaderBytes ?? DEFAULT_MAX_HEADER_BYTES;
  requireLimit('maxFrameBytes', maxFrameBytes);
  requireLimit('maxFrames', maxFrames, true);
  requireLimit('maxArchiveBytes', maxArchiveBytes);
  requireLimit('maxHeaderBytes', maxHeaderBytes);

  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    toArrayBuffer(options.key),
    WEB_CRYPTO_ALGORITHM,
    false,
    ['decrypt'],
  );
  try {
    const magic = await readExact(source, MAGIC.byteLength);
    if (!MAGIC.every((byte, index) => magic[index] === byte)) throw new Error('Streaming archive magic is invalid');
    const headerLength = new DataView(
      (await readExact(source, 4)).buffer,
    ).getUint32(0, true);
    if (headerLength === 0 || headerLength > maxHeaderBytes) throw new Error('Streaming archive header length is invalid');
    const headerBytes = await readExact(source, headerLength);
    const header = parseHeader(headerBytes);
    let physicalBytes = MAGIC.byteLength + 4 + headerBytes.byteLength;
    if (physicalBytes > maxArchiveBytes) throw new Error('Streaming archive exceeds size limit');

    const hash = sha256.create();
    const nonces = new Set<string>();
    let frameCount = 0;
    let payloadBytes = 0;
    let plaintextBytes = 0;
    let sawEnd = false;

    while (!sawEnd) {
      if (frameCount >= maxFrames) throw new Error('Streaming archive frame count exceeds limit');
      const frameHeader = await readExact(source, 14);
      const view = new DataView(frameHeader.buffer);
      const typeLength = readU16(view, 0);
      const index = readU32(view, 2);
      const plaintextLength = readU32(view, 6);
      const ciphertextLength = readU32(view, 10);
      if (typeLength === 0) throw new Error('Streaming archive frame type is empty');
      if (index !== frameCount) throw new Error('Streaming archive frame order is invalid');
      if (plaintextLength > maxFrameBytes) throw new Error('Streaming archive frame exceeds plaintext limit');
      if (ciphertextLength !== plaintextLength + TAG_BYTES) throw new Error('Streaming archive ciphertext length is invalid');
      const frameBytesLength = 14 + typeLength + NONCE_BYTES + ciphertextLength;
      if (physicalBytes + frameBytesLength > maxArchiveBytes) throw new Error('Streaming archive exceeds size limit');
      const typeBytes = await readExact(source, typeLength);
      const nonce = await readExact(source, NONCE_BYTES);
      const ciphertext = await readExact(source, ciphertextLength);
      const nonceId = hex(nonce);
      if (nonces.has(nonceId)) throw new Error('Streaming archive nonce reuse is forbidden');
      nonces.add(nonceId);
      const type = new TextDecoder('utf-8', { fatal: true }).decode(typeBytes);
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
      if (plaintext.byteLength !== plaintextLength) throw new Error('Streaming archive frame length is invalid');
      const frameBytes = concat([frameHeader, typeBytes, nonce, ciphertext]);
      physicalBytes += frameBytes.byteLength;
      hash.update(frameBytes);
      payloadBytes += frameBytes.byteLength;
      plaintextBytes += plaintextLength;
      if (payloadBytes > maxArchiveBytes) throw new Error('Streaming archive exceeds size limit');
      frameCount += 1;
      if (type === END_TYPE) {
        if (plaintextLength !== 0) throw new Error('Streaming archive end frame must be empty');
        sawEnd = true;
      } else {
        yield { type, index, data: plaintext };
      }
    }

    const sealLength = new DataView((await readExact(source, 4)).buffer).getUint32(0, true);
    if (sealLength === 0 || sealLength > maxHeaderBytes) throw new Error('Streaming archive end seal length is invalid');
    if (physicalBytes + 4 + NONCE_BYTES + sealLength + TAG_BYTES > maxArchiveBytes) throw new Error('Streaming archive exceeds size limit');
    const sealNonce = await readExact(source, NONCE_BYTES);
    const sealNonceId = hex(sealNonce);
    if (nonces.has(sealNonceId)) throw new Error('Streaming archive nonce reuse is forbidden');
    const sealCiphertext = await readExact(source, sealLength + TAG_BYTES);
    const summaryBytes = new Uint8Array(
      await crypto.subtle.decrypt(
        {
          name: WEB_CRYPTO_ALGORITHM,
          iv: toArrayBuffer(sealNonce),
          additionalData: toArrayBuffer(sealAad(headerBytes, payloadBytes)),
          tagLength: TAG_BYTES * 8,
        },
        cryptoKey,
        toArrayBuffer(sealCiphertext),
      ),
    );
    const summary = parseSummary(summaryBytes);
    const actualHash = hex(hash.digest());
    if (
      summary.archiveId !== header.archiveId ||
      summary.frameCount !== frameCount ||
      summary.payloadBytes !== payloadBytes ||
      summary.plaintextBytes !== plaintextBytes ||
      summary.payloadHash !== actualHash
    ) {
      throw new Error('Streaming archive end seal does not match its payload');
    }
    const trailing = await source.read(1);
    if (trailing && trailing.byteLength > 0) throw new Error('Streaming archive contains trailing bytes');
    return summary;
  } finally {
    await source.close?.();
  }
}

export async function readArchive(
  source: ArchiveSource,
  keyOrOptions: Uint8Array | ReadArchiveOptions,
): Promise<DecodedStreamingArchive> {
  const frames: ArchiveFrame[] = [];
  const iterator = iterateArchive(source, keyOrOptions);
  while (true) {
    const next = await iterator.next();
    if (next.done) return { archiveId: next.value.archiveId, frames, summary: next.value };
    frames.push(next.value);
  }
}
