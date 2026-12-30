/**
 * The daily storm: every player gets the same storm number, seed, destination and encounter
 * timing on a given (local) calendar day. Storm #1 is 14 Dec 2026. `?storm=N` overrides the number.
 */
const EPOCH_Y = 2026;
const EPOCH_M = 11; // December (0-based)
const EPOCH_D = 14;
const DAY_MS = 86_400_000;

/** Storm number for a local calendar date (Storm #1 = 14 Dec 2026). */
export function stormNumberFor(date: Date): number {
  const today = Date.UTC(date.getFullYear(), date.getMonth(), date.getDate());
  const epoch = Date.UTC(EPOCH_Y, EPOCH_M, EPOCH_D);
  return Math.max(1, Math.floor((today - epoch) / DAY_MS) + 1);
}

/** The calendar day (local) of a storm number: the inverse of stormNumberFor. */
export function stormDateFor(storm: number): Date {
  return new Date(EPOCH_Y, EPOCH_M, EPOCH_D + storm - 1);
}

/** False when an earlier (or later) storm is being replayed with `?storm=N`. */
export function isTodaysStorm(storm: number): boolean {
  return storm === stormNumberFor(new Date());
}

/** Today's storm number, or the `?storm=N` override from the URL. */
export function currentStormNumber(): number {
  try {
    const q = new URLSearchParams(window.location.search).get('storm');
    const n = q ? parseInt(q, 10) : NaN;
    if (Number.isFinite(n) && n >= 1) return n;
  } catch {
    /* no window (tests) */
  }
  return stormNumberFor(new Date());
}

/** 32-bit seed for a storm number (integer hash; never 0). */
export function stormSeed(storm: number): number {
  let h = (storm * 0x9e3779b1) >>> 0;
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b) >>> 0;
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35) >>> 0;
  h ^= h >>> 16;
  return h >>> 0 || 1;
}

/** Deterministic xorshift32 generator in [0, 1). */
export function makeRng(seed: number): () => number {
  let x = seed >>> 0 || 1;
  return () => {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    return x / 4294967296;
  };
}
