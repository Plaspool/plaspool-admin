import { describe, expect, it } from 'vitest';
import { canonicalDatabaseJson, parseDatabaseJson } from './values';

describe('lossless database value codec', () => {
  it('round-trips bigint values beyond JavaScript safe integer range', () => {
    const value = { amount: 9007199254740993123456789n, nested: [1n, -2n] };
    const text = canonicalDatabaseJson(value);

    expect(text).toContain('"$plaspool":"bigint"');
    expect(parseDatabaseJson(text)).toEqual(value);
  });

  it('round-trips BSON-unsafe and percent-containing keys', () => {
    const value = {
      'a.b': 1,
      $plaspool: 'user-data',
      '%2E': 'literal',
      nested: { '$type': 'not-a-tag' },
    };

    expect(parseDatabaseJson(canonicalDatabaseJson(value))).toEqual(value);
  });

  it('does not confuse user objects with bigint tags', () => {
    const value = { $plaspool: 'bigint', value: 'not a bigint' };
    expect(parseDatabaseJson(canonicalDatabaseJson(value))).toEqual(value);
  });

  it('preserves null, arrays, booleans, and finite numbers', () => {
    const value = { nil: null, yes: true, no: false, list: [0, -1, 1.5, 'x'] };
    expect(parseDatabaseJson(canonicalDatabaseJson(value))).toEqual(value);
  });

  it('rejects sparse arrays and circular objects', () => {
    expect(() => canonicalDatabaseJson(new Array(2))).toThrow(/sparse/i);
    const value: Record<string, unknown> = {};
    value.self = value;
    expect(() => canonicalDatabaseJson(value)).toThrow(/circular/i);
  });

  it('rejects non-finite numbers and unsupported values', () => {
    expect(() => canonicalDatabaseJson({ value: Number.NaN })).toThrow();
    expect(() => canonicalDatabaseJson({ value: undefined })).toThrow();
    expect(() => canonicalDatabaseJson({ value: () => 1 })).toThrow();
  });

  it('enforces depth and node limits', () => {
    expect(() => canonicalDatabaseJson({ a: { b: 1 } }, { maxDepth: 1 })).toThrow(/depth/i);
    expect(() => canonicalDatabaseJson({ a: 1, b: 2 }, { maxNodes: 1 })).toThrow(/node/i);
  });
});
