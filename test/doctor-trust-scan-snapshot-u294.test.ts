import { describe, expect, test } from 'bun:test';
import { trustScanEntry } from '../src/commands/doctor/checks/trust-scan.ts';
import type { DoctorContext } from '../src/commands/doctor/context.ts';
import type { Check } from '../src/commands/doctor.ts';

// U294: doctor trust_scan consumes readTrustScanState.count_snapshot — the
// RR/READ-COMMITTED-fallback distinction must appear in details AND message.
function ctxWith(opts: { failTx?: boolean } = {}): DoctorContext {
  return {
    engine: {
      transaction: async (fn: (tx: unknown) => Promise<void>) => {
        if (opts.failTx) throw new Error('simulated tx failure');
        return fn({ executeRaw: async () => [] });
      },
      executeRaw: async () => [],
      getConfig: async (k: string) => (k === 'version' ? '272' : (k === 'write_gate_scan' ? JSON.stringify({ detector_version: 1, ids: {}, complete: true }) : null)),
    },
  } as unknown as DoctorContext;
}

describe('U294 doctor trust_scan count_snapshot', () => {
  test('RR state surfaces repeatable_read in details and message', async () => {
    const checks = (await trustScanEntry.run(ctxWith())) as Check[];
    const c = checks.find(x => x.name === 'trust_scan')!;
    expect((c.details as Record<string, unknown>).count_snapshot).toBe('repeatable_read');
    expect(c.message).toContain('REPEATABLE READ');
  });
  test('fallback state is distinguishable in doctor output', async () => {
    const checks = (await trustScanEntry.run(ctxWith({ failTx: true }))) as Check[];
    const c = checks.find(x => x.name === 'trust_scan')!;
    expect((c.details as Record<string, unknown>).count_snapshot).toBe('read_committed_fallback');
    expect(c.message).toContain('READ COMMITTED fallback');
  });
});
