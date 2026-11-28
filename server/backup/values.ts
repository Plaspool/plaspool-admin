import { canonicalJson, type CanonicalJsonOptions } from './archive';

function encodeKey(key: string): string {
  return key.replace(/%/g, '%25').replace(/\./g, '%2E').replace(/^\$/, '%24');
}

function decodeKey(key: string): string {
  return key.replace(/^%24/, '$').replace(/%2E/g, '.').replace(/%25/g, '%');
}

function encodeValue(
  value: unknown,
  options: CanonicalJsonOptions,
  ancestors: WeakSet<object>,
  counter: { nodes: number },
): unknown {
  counter.nodes += 1;
  if (counter.nodes > (options.maxNodes ?? 100_000)) throw new Error('Database JSON node count exceeds limit');
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('Database JSON numbers must be finite');
    return value;
  }
  if (typeof value === 'bigint') return { $plaspool: 'bigint', value: value.toString() };
  if (typeof value === 'undefined' || typeof value === 'function' || typeof value === 'symbol') {
    throw new Error(`Unsupported database JSON value: ${typeof value}`);
  }
  if (typeof value !== 'object') throw new Error('Unsupported database JSON value');
  if (ancestors.has(value)) throw new Error('Database JSON contains a circular reference');

  if (Array.isArray(value)) {
    ancestors.add(value);
    try {
      const output: unknown[] = [];
      for (let index = 0; index < value.length; index += 1) {
        if (!Object.hasOwn(value, index)) throw new Error('Database JSON sparse arrays are not supported');
        output.push(encodeValue(value[index], options, ancestors, counter));
      }
      return output;
    } finally {
      ancestors.delete(value);
    }
  }

  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new Error('Database JSON objects must be plain objects');
  }
  if (Object.getOwnPropertySymbols(value).length > 0) {
    throw new Error('Database JSON symbol-keyed properties are not supported');
  }
  const descriptors = Object.getOwnPropertyDescriptors(value);
  for (const [key, descriptor] of Object.entries(descriptors)) {
    if (!descriptor.enumerable) throw new Error(`Database JSON non-enumerable property is not supported: ${key}`);
    if ('get' in descriptor || 'set' in descriptor) {
      throw new Error('Database JSON accessor properties are not supported');
    }
  }

  ancestors.add(value);
  try {
    const output: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const key of Object.keys(value).sort()) {
      output[encodeKey(key)] = encodeValue(
        (value as Record<string, unknown>)[key],
        options,
        ancestors,
        counter,
      );
    }
    return output;
  } finally {
    ancestors.delete(value);
  }
}

function decodeValue(value: unknown): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number') {
    return value;
  }
  if (Array.isArray(value)) return value.map((entry) => decodeValue(entry));
  if (!value || typeof value !== 'object') throw new Error('Database JSON contains an unsupported value');
  const record = value as Record<string, unknown>;
  if (Object.hasOwn(record, '$plaspool')) {
    const keys = Object.keys(record).sort();
    if (keys.length !== 2 || keys[0] !== '$plaspool' || keys[1] !== 'value') {
      throw new Error('Database JSON contains a malformed type tag');
    }
    if (record.$plaspool !== 'bigint' || typeof record.value !== 'string' || !/^-?\d+$/.test(record.value)) {
      throw new Error('Database JSON contains an unsupported type tag');
    }
    return BigInt(record.value);
  }
  const output: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const [key, entry] of Object.entries(record)) output[decodeKey(key)] = decodeValue(entry);
  return output;
}

export function canonicalDatabaseJson(value: unknown, options: CanonicalJsonOptions = {}): string {
  return canonicalJson(encodeValue(value, options, new WeakSet(), { nodes: 0 }), options);
}

export function parseDatabaseJson(text: string): unknown {
  return decodeValue(JSON.parse(text));
}
