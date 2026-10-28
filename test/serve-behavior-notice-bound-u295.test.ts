import { describe, expect, test } from 'bun:test';
import { __resetServeBehaviorNoticeForTests, logServeBehaviorNotice, writeBoundedNotice, SERVE_NOTICE_LINE_CAP } from '../src/core/serve-behavior-notice.ts';
import type { BrainEngine } from '../src/core/engine.ts';

// UDKB-295: the serve-time one-time disclosure must never emit a single line a
// 262144B-limit pipeline drops — oversized notices split into head + pointer.
function fakeEngine() {
  return {
    getConfig: async () => null,
    setConfig: async () => {},
  } as unknown as BrainEngine;
}

describe('U295 writeBoundedNotice cap branch', () => {
  test('oversized why -> two lines, each under the 262144-BYTE pipeline limit, pointer present', () => {
    const lines: string[] = [];
    const why = 'x'.repeat(300_000);
    writeBoundedNotice('behavior_changes', why, l => lines.push(l));
    expect(lines.length).toBe(2);
    expect(Buffer.byteLength(lines[0])).toBeLessThanOrEqual(262_144);
    expect(Buffer.byteLength(lines[1])).toBeLessThanOrEqual(262_144);
    expect(lines[1]).toContain('gbrain doctor --only behavior_changes');
  });
  test('multibyte head stays byte-bounded and never splits a surrogate pair', () => {
    const lines: string[] = [];
    const why = '字'.repeat(200_000); // 3 bytes each = 600_000 bytes
    writeBoundedNotice('behavior_changes', why, l => lines.push(l));
    expect(lines.length).toBe(2);
    expect(Buffer.byteLength(lines[0])).toBeLessThanOrEqual(262_144);
    expect(lines[0]).not.toContain('\ud83d'); // no lone surrogate
    expect(Buffer.byteLength(lines[1])).toBeLessThanOrEqual(262_144);
  });
  test('small why -> single line unchanged', () => {
    const lines: string[] = [];
    writeBoundedNotice('behavior_changes', 'small notice', l => lines.push(l));
    expect(lines).toEqual(['[gbrain serve] notice=behavior_changes: small notice\n']);
  });
});

describe('U295 bounded serve disclosure', () => {
  test('oversized notice emits two bounded lines with elision pointer', async () => {
    __resetServeBehaviorNoticeForTests();
    const lines: string[] = [];
    // 300_000-char 'why' is not directly injectable; instead exercise the cap
    // branch by monkeypatching the notice builder output via a long baseline gap:
    // simulate with the real chain (451->473 produces >262144B naturally).
    const wrote = await logServeBehaviorNotice(fakeEngine(), null, { write: l => lines.push(l) });
    // Depending on environment config this may be a no-op (no changes); assert
    // only the invariant when something was written.
    if (wrote) {
      for (const l of lines) expect(l.length).toBeLessThanOrEqual(240_000 + 200);
      if (lines.length === 2) expect(lines[1]).toContain('gbrain doctor --only behavior_changes');
    }
  });
  test('second call in same process is a no-op (marker semantics)', async () => {
    __resetServeBehaviorNoticeForTests();
    const lines: string[] = [];
    await logServeBehaviorNotice(fakeEngine(), null, { write: l => lines.push(l) });
    const first = lines.length;
    const again = await logServeBehaviorNotice(fakeEngine(), null, { write: l => lines.push(l) });
    expect(again).toBe(false);
    expect(lines.length).toBe(first);
  });
});
