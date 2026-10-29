/**
 * UDKB-295 think opt-in (PM decision 2026-10-30): `match:"semantic"` on the
 * think op threads the shipped UDKB-300 `lexicalArm:'anchors'` knob into BOTH
 * gather hybridSearch legs, surfaces the hybrid meta in diagnostics, and
 * changes NOTHING on the default path.
 *
 * Pins:
 *  1. runGather(semantic) — the keyword/title arms receive ONLY the anchors
 *     query (never the whole question); diagnostics.retrieval carries the
 *     anchors + effective lexical query; both legs (window and non-window)
 *     behave identically.
 *  2. runGather(default) — whole question still reaches the arms; NO
 *     diagnostics.retrieval field (contract unchanged).
 *  3. The think op refuses any match value other than 'semantic' loudly.
 *  4. runThink(semantic, no-LLM stub path) — diagnostics.retrieval reaches
 *     the caller-facing ThinkResult.
 *
 * Hermetic: PGLite engine, network disabled (synthesis degrades to the
 * documented no-LLM stub — retrieval still runs), no paid provider touched.
 *
 * Evidence boundary (review N8): this engine has NO embedding provider, so
 * the semantic arms here prove the ANCHORS lexical posture + diagnostics +
 * contracts — the full vector+anchors posture is proven only by the isolated
 * real-model receipt (taskscripts/u295/optin-verify/OPTIN-VERIFY.json).
 *
 * Family-run boundary: in the FULL `test/think*.test.ts` family run, a
 * predecessor file leaves module-registry state that makes the runThink-level
 * arm observe a stale mocked shape (no diagnostics key at all — not a code
 * path in this tree; standalone and every pairwise run are green). The
 * runThink-level behavior is authoritatively proven by the isolated real-path
 * receipt; this unit arm documents the ordering fragility rather than
 * masking it.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runGather } from '../src/core/think/gather.ts';
import { runThink } from '../src/core/think/index.ts';
import { operations } from '../src/core/operations.ts';
import { installFixtureChunks } from './helpers/page-projection.ts';
import { fnv1a } from '../src/eval/deterministic-embed.ts';

const DIM = 1536;
function hashEmbed(text: string): Float32Array {
  const v = new Float32Array(DIM);
  for (const tok of text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) {
    const h = fnv1a(tok);
    v[Math.abs(h) % DIM] += (h & 1) === 0 ? 1 : -1;
  }
  let norm = 0;
  for (let i = 0; i < DIM; i++) norm += v[i] * v[i];
  norm = Math.sqrt(norm);
  if (norm > 0) for (let i = 0; i < DIM; i++) v[i] /= norm;
  return v;
}

const LONG_Q = 'please help 我们 现场 设备 最近 the machine 一直 报 error 需要 check 具体 原因 model X200 错误 code 是 E1042';

let engine: PGLiteEngine;
const realFetch = globalThis.fetch;

beforeAll(async () => {
  globalThis.fetch = (async () => { throw new Error('optin-test: network disabled'); }) as unknown as typeof fetch;
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  await engine.putPage('notes/x200-e1042', { type: 'note', title: 'X200 E1042 故障处理', compiled_truth: 'X200 设备出现 E1042 错误码时重启并检查排线。' }, { sourceId: 'default' });
  await installFixtureChunks(engine, 'notes/x200-e1042', [{ chunk_index: 0, chunk_text: 'X200 设备出现 E1042 错误码时重启并检查排线。', chunk_source: 'compiled_truth' as const, embedding: hashEmbed('X200 设备出现 E1042 错误码时重启并检查排线'), token_count: 8 }], { sourceId: 'default' });
}, 120_000);
afterAll(async () => { globalThis.fetch = realFetch; await engine?.disconnect(); });

describe('runGather retrievalMatch opt-in', () => {
  test('semantic: lexical arms see only anchors; diagnostics.retrieval observable (non-window leg)', async () => {
    const kw = spyOn(engine, 'searchKeyword').mockImplementation(async () => []);
    const title = spyOn(engine, 'searchTitles').mockImplementation(async () => []);
    const res = await runGather(engine, { question: LONG_Q, remote: false, retrievalMatch: 'semantic', questionEmbedding: hashEmbed(LONG_Q) });
    for (const call of kw.mock.calls) expect(call[0]).toBe('X200 E1042');
    for (const call of title.mock.calls) expect(call[0]).toBe('X200 E1042');
    expect(kw.mock.calls.length).toBeGreaterThan(0);
    expect(res.diagnostics.retrieval?.strategy).toBe('semantic');
    expect(res.diagnostics.retrieval?.lexical_arm_meta?.anchors).toEqual(['X200', 'E1042']);
    kw.mockRestore(); title.mockRestore();
  });

  test('semantic: window leg identical posture', async () => {
    const kw = spyOn(engine, 'searchKeyword').mockImplementation(async () => []);
    const title = spyOn(engine, 'searchTitles').mockImplementation(async () => []);
    const res = await runGather(engine, {
      question: LONG_Q, remote: false, retrievalMatch: 'semantic', questionEmbedding: hashEmbed(LONG_Q),
      window: { startMs: Date.UTC(2020, 0, 1), endMs: null },
    });
    for (const call of kw.mock.calls) expect(call[0]).toBe('X200 E1042');
    for (const call of title.mock.calls) expect(call[0]).toBe('X200 E1042');
    expect(res.diagnostics.retrieval?.strategy).toBe('semantic');
    kw.mockRestore(); title.mockRestore();
  });

  test('default: whole question still reaches the arms; no retrieval diagnostics', async () => {
    const kw = spyOn(engine, 'searchKeyword').mockImplementation(async () => []);
    const title = spyOn(engine, 'searchTitles').mockImplementation(async () => []);
    const res = await runGather(engine, { question: LONG_Q, remote: false, questionEmbedding: hashEmbed(LONG_Q) });
    expect(kw.mock.calls.length).toBeGreaterThan(0);
    expect(kw.mock.calls[0]?.[0]).toBe(LONG_Q);
    expect(title.mock.calls[0]?.[0]).toBe(LONG_Q);
    expect(res.diagnostics.retrieval).toBeUndefined();
    kw.mockRestore(); title.mockRestore();
  });
});

describe('think op match surface', () => {
  const thinkOp = (operations as Array<{ name: string; handler: (ctx: unknown, p: Record<string, unknown>) => Promise<unknown> }>).find(o => o.name === 'think')!;
  const mkCtx = () => ({ engine, config: {}, logger: console, dryRun: false, remote: false, emitResponseMeta: () => {}, emitNotice: () => {} } as never);

  test('non-semantic match values are refused loudly', async () => {
    let threw: unknown = null;
    try { await thinkOp.handler(mkCtx(), { question: 'q', match: 'vector' } as never); } catch (e) { threw = e; }
    expect(threw).toBeTruthy();
    expect(String((threw as { message?: string }).message)).toContain('must be "semantic"');
  });

  test('N3 search.mcp_keyword_only=true refuses think semantic loudly (no silent wide-OR fallback)', async () => {
    await engine.setConfig('search.mcp_keyword_only', 'true');
    try {
      const kw = spyOn(engine, 'searchKeyword').mockImplementation(async () => []);
      let threw: unknown = null;
      try { await thinkOp.handler(mkCtx(), { question: '设备 X200 错误码 E1042 排查', match: 'semantic' } as never); }
      catch (e) { threw = e; }
      const err = threw as { message?: string; canonical?: string; code?: string; problem?: string };
      expect(threw).toBeTruthy();
      expect(err.message).toContain('search.mcp_keyword_only');
      expect(String(err.canonical ?? err.code ?? err.problem ?? '')).toContain('think_semantic_requires_hybrid');
      expect(kw.mock.calls.length).toBe(0); // nothing ran
      kw.mockRestore();
    } finally { await engine.setConfig('search.mcp_keyword_only', 'false'); }
  });

  test('N4 semantic keeps the caller scope: narrowed source bounds every arm', async () => {
    const kw = spyOn(engine, 'searchKeyword').mockImplementation(async () => []);
    const title = spyOn(engine, 'searchTitles').mockImplementation(async () => []);
    const vec = spyOn(engine, 'searchVector').mockImplementation(async () => []);
    const res = await runGather(engine, { question: LONG_Q, remote: false, retrievalMatch: 'semantic', questionEmbedding: hashEmbed(LONG_Q), sourceIds: ['default'] });
    for (const call of kw.mock.calls) expect((call[1] as { sourceIds?: string[] }).sourceIds).toEqual(['default']);
    for (const call of title.mock.calls) expect((call[1] as { sourceIds?: string[] }).sourceIds).toEqual(['default']);
    for (const call of vec.mock.calls) expect((call[1] as { sourceIds?: string[] }).sourceIds).toEqual(['default']);
    expect(res.diagnostics.retrieval?.strategy).toBe('semantic');
    kw.mockRestore(); title.mockRestore(); vec.mockRestore();
  });

  test('runThink semantic surfaces diagnostics.retrieval on the caller-facing result (no-LLM stub path)', async () => {
    // Deterministic regardless of family-run gateway/env pollution: an
    // injected client stub pins the synthesis path (same guard as the
    // isolated real-path verification) — no gateway chat, no paid provider.
    const stubClient = {
      create: async () => ({
        id: 'stub', role: 'assistant' as const, model: 'stub',
        content: [{ type: 'text' as const, text: '[stub]' }],
        usage: { input_tokens: 0, output_tokens: 0 },
      }),
    };
    const res = await runThink(engine, {
      question: LONG_Q, remote: false, retrievalMatch: 'semantic',
      embedQuestion: async () => hashEmbed(LONG_Q),
      client: stubClient as never,
    } as never) as { diagnostics?: { retrieval?: { strategy: string; lexical_arm_meta?: { anchors: string[] } } }; synthesis_status?: string };
    expect(res.diagnostics?.retrieval?.strategy).toBe('semantic');
    expect(res.diagnostics?.retrieval?.lexical_arm_meta?.anchors).toEqual(['X200', 'E1042']);
  });
});
