import { describe, expect, it } from 'vitest';
import {
  asEra,
  eraBounds,
  eraOf,
  ERAS,
  LAUNCH_AT,
  PUBLIC_ERA,
} from './era';

describe('eraBounds', () => {
  it('gives pre-launch everything before the boundary', () => {
    expect(eraBounds('prelaunch')).toEqual({ from: 0, to: LAUNCH_AT });
  });

  it('gives launch the boundary and everything after it', () => {
    const bounds = eraBounds('launch');
    expect(bounds.from).toBe(LAUNCH_AT);
    // An open upper bound rather than `Date.now()`, so a row stamped by a writer
    // whose clock runs slightly ahead still belongs to the era it was written in.
    expect(bounds.to).toBe(Number.MAX_SAFE_INTEGER);
  });

  it('tiles the timeline with no gap and no overlap', () => {
    const pre = eraBounds('prelaunch');
    const post = eraBounds('launch');
    expect(post.from).toBe(pre.to);
    for (const stamp of [0, LAUNCH_AT - 1, LAUNCH_AT, LAUNCH_AT + 1]) {
      const inside = [pre, post].filter((b) => stamp >= b.from && stamp < b.to);
      expect(inside).toHaveLength(1);
    }
  });
});

describe('eraOf', () => {
  it('reads the boundary as belonging to launch, not to the era before it', () => {
    expect(eraOf(LAUNCH_AT)).toBe('launch');
    expect(eraOf(LAUNCH_AT - 1)).toBe('prelaunch');
  });

  it('is the inverse of eraBounds for every era', () => {
    for (const era of ERAS) {
      const { from, to } = eraBounds(era);
      expect(eraOf(from)).toBe(era);
      expect(eraOf(to - 1)).toBe(era);
    }
  });
});

describe('asEra', () => {
  it.each([['prelaunch'], ['launch'], [undefined], [null], ['LAUNCH'], [''], [42], [{}]])(
    'folds %j to a real era rather than refusing it',
    (value) => {
      expect(ERAS).toContain(asEra(value));
    },
  );

  it('defaults an unknown spelling to the archive', () => {
    // The safe half of the same choice `requestEra` documents: a caller that
    // sends nothing sees what it saw before the feature existed.
    expect(asEra('next-quarter')).toBe('prelaunch');
  });
});

describe('the go-live switches', () => {
  it('serves the launch catalogue publicly, because the constant has been flipped', () => {
    // Asserted rather than assumed, because this value is the go-live switch: the
    // launch half has to hold priced, active products before it is deployed, or
    // the storefront serves an empty shop. The archive stays admin-only either
    // way — `asEra` and `requestEra` still fall back to `prelaunch`.
    expect(PUBLIC_ERA).toBe('launch');
  });

  it('puts the boundary on a local midnight, not on an arbitrary millisecond', () => {
    const boundary = new Date(LAUNCH_AT);
    expect(boundary.getUTCHours()).toBe(21);
    expect(boundary.getUTCMinutes()).toBe(0);
    expect(boundary.getUTCSeconds()).toBe(0);
  });
});
