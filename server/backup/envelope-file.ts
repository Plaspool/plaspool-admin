import { canonicalJson } from './archive';
import type { SerializedPassphraseEnvelope } from './crypto';
import type { ArchiveSource } from './stream';

const MAGIC = new TextEncoder().encode('PSPK1');
const MAX_ENVELOPE_BYTES = 64 * 1024;

function u32(value: number): Uint8Array {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value, true);
  return bytes;
}

async function readExact(source: ArchiveSource, length: number): Promise<Uint8Array> {
  const output = new Uint8Array(length);
  let offset = 0;
  while (offset < length) {
    const chunk = await source.read(length - offset);
    if (!chunk || chunk.byteLength === 0) throw new Error('Archive envelope prefix is truncated');
    if (chunk.byteLength > length - offset) throw new Error('Archive source returned too many bytes');
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}

export function encodeEnvelopeFilePrefix(envelope: SerializedPassphraseEnvelope): Uint8Array {
  const json = new TextEncoder().encode(canonicalJson(envelope));
  if (json.byteLength > MAX_ENVELOPE_BYTES) throw new Error('Archive envelope is too large');
  const output = new Uint8Array(MAGIC.byteLength + 4 + json.byteLength);
  output.set(MAGIC, 0);
  output.set(u32(json.byteLength), MAGIC.byteLength);
  output.set(json, MAGIC.byteLength + 4);
  return output;
}

export async function readEnvelopeFilePrefix(source: ArchiveSource): Promise<{ envelope: SerializedPassphraseEnvelope }> {
  const magic = await readExact(source, MAGIC.byteLength);
  if (!MAGIC.every((byte, index) => magic[index] === byte)) throw new Error('Archive envelope magic is invalid');
  const length = new DataView((await readExact(source, 4)).buffer).getUint32(0, true);
  if (length === 0 || length > MAX_ENVELOPE_BYTES) throw new Error('Archive envelope length is invalid');
  const json = await readExact(source, length);
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(json));
  } catch {
    throw new Error('Archive envelope is not valid JSON');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Archive envelope is invalid');
  return { envelope: value as SerializedPassphraseEnvelope };
}
