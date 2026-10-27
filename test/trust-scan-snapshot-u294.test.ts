import { describe, expect, test } from 'bun:test';
import { readTrustScanState } from '../src/core/eligibility/scan.ts';
import type { BrainEngine } from '../src/core/engine.ts';

// U294 targeted: readTrustScanState counts under REPEATABLE READ and reports
// count_snapshot explicitly; a transaction failure falls back READ COMMITTED
// with count_snapshot='read_committed_fallback' (never silently claimed RR).
function mockEngine(rows: number, opts: { failTx?: boolean } = {}) {
  let batchServed = false;
  const eng = {
    executeRaw: async () => {
      if (opts.failTx && !batchServed) { batchServed = true; return Array.from({ length: rows }, (_, i) => ({ id: i + 1 })); }
      if (!opts.failTx && !batchServed) { batchServed = true; return Array.from({ length: rows }, (_, i) => ({ id: i + 1 })); }
      return [];
    },
    transaction: async (fn: (tx: unknown) => Promise<void>) => {
      if (opts.failTx) throw new Error('simulated tx failure');
      return fn(eng);
    },
    getConfig: async () => null,
  } as unknown as BrainEngine;
  return eng;
}

describe('U294 trust scan snapshot', () => {
  test('RR success reports repeatable_read', async () => {
    const st = await readTrustScanState(mockEngine(3));
    expect(st.count_snapshot).toBe('repeatable_read');
    expect(st.total_unscanned).toBeGreaterThanOrEqual(0);
  });
  test('tx failure falls back explicitly', async () => {
    const st = await readTrustScanState(mockEngine(3, { failTx: true }));
    expect(st.count_snapshot).toBe('read_committed_fallback');
  });
});
