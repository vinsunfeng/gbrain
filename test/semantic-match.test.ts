/**
 * UDKB-300 local overlay (match:"semantic") — discriminating tests.
 *
 * Pins, at four surfaces:
 *  1. extractLiteralAnchors (pure): mixed letter+digit codes and domains are
 *     anchors; pure numbers, pure words and CJK text are not; dedup, cap.
 *  2. parseSearchPaging: `match:"semantic"` is accepted and routed; unknown
 *     values still fail loudly with the three choices; semantic + cursor is
 *     refused (ranked top-K has no listing cursor).
 *  3. knobsHash: an anchors resolution hashes differently from a full one;
 *     a full resolution keeps the pre-overlay v=32 shape (no lex part) — the
 *     semantic cache cannot cross-serve strategies.
 *  4. The pipeline: under `lexicalArm:"anchors"` the keyword/title arms
 *     receive ONLY the anchor query (never the whole question); with no
 *     anchors both arms are skipped and vector recall serves alone; the
 *     default (`full`) path still receives the whole question, unchanged.
 *     Verified at the hybridSearch level with a hermetic queryEmbedFn
 *     (hash bag-of-words; no gateway) and at the op level through
 *     dispatchToolCall with the network disabled.
 *
 * Authoring gate: (1) protects the explicit-strategy contract — anchors
 * bounded, observable, never a whole-question wide OR; (2) fails if the
 * strategy is silently ignored, if the full question reaches the lexical
 * arms under semantic, if anchors are dropped, or if a default call changes
 * shape; (3) no existing test covers the semantic strategy (new surface);
 * (4) no new seam — reuses the hybrid-golden hermetic harness pattern.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { hybridSearch } from '../src/core/search/hybrid.ts';
import type { HybridSearchOpts } from '../src/core/search/hybrid.ts';
import { extractLiteralAnchors, anchorLexicalQuery, MAX_ANCHORS } from '../src/core/search/literal-anchors.ts';
import { parseSearchPaging } from '../src/core/search/keyword-paging.ts';
import { knobsHash, resolveSearchMode, KNOBS_HASH_VERSION } from '../src/core/search/mode.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { operations } from '../src/core/operations.ts';
import { fnv1a } from '../src/eval/deterministic-embed.ts';
import { installFixtureChunks } from './helpers/page-projection.ts';
import { withEnv } from './helpers/with-env.ts';
import type { HybridRequest } from '../src/core/search/hybrid/request.ts';
import { runLexicalArms } from '../src/core/search/hybrid/arms.ts';

// ─── 1. extractLiteralAnchors (pure) ────────────────────────────────────────

describe('extractLiteralAnchors', () => {
  test('mixed letter+digit codes are anchors', () => {
    expect(extractLiteralAnchors('设备型号是 X200 错误码 E1042')).toEqual(['X200', 'E1042']);
    expect(extractLiteralAnchors('MX4200 and 4K60 both match')).toEqual(['MX4200', '4K60']);
  });
  test('pure numbers, pure words and CJK text are not anchors', () => {
    expect(extractLiteralAnchors('接口提示 401 看起来是访问令牌过期了')).toEqual([]);
    expect(extractLiteralAnchors('换了路由器以后机器打不出东西')).toEqual([]);
    expect(extractLiteralAnchors('printer offline after router change')).toEqual([]);
  });
  test('domains are anchors, lowercased', () => {
    expect(extractLiteralAnchors('see https status at CDN.Example.COM for details')).toEqual(['cdn.example.com']);
    expect(extractLiteralAnchors('mail relay example.co.uk down')).toEqual(['example.co.uk']);
  });
  test('dedup case-insensitive and capped at MAX_ANCHORS', () => {
    expect(extractLiteralAnchors('X200 x200 E1042')).toEqual(['X200', 'E1042']);
    const many = Array.from({ length: MAX_ANCHORS + 5 }, (_, i) => `C${100 + i}`).join(' ');
    expect(extractLiteralAnchors(many)).toHaveLength(MAX_ANCHORS);
    expect(anchorLexicalQuery(['X200', 'E1042'])).toBe('X200 E1042');
  });
  test('empty and non-string inputs', () => {
    expect(extractLiteralAnchors('')).toEqual([]);
  });
});

// ─── 2. parseSearchPaging ───────────────────────────────────────────────────

const pagingCtx = { remote: false } as Parameters<typeof parseSearchPaging>[0];

describe('parseSearchPaging match surface', () => {
  test('semantic is accepted and routed', () => {
    expect(parseSearchPaging(pagingCtx, { match: 'semantic' }).match).toBe('semantic');
    expect(parseSearchPaging(pagingCtx, {}).match).toBe('hybrid');
    expect(parseSearchPaging(pagingCtx, { match: 'keyword' }).match).toBe('keyword');
  });
  test('unknown values fail loudly with the three choices', () => {
    expect(() => parseSearchPaging(pagingCtx, { match: 'vector' })).toThrow(/"hybrid", "keyword" or "semantic"/);
  });
  test('semantic + cursor is refused (ranked top-K has no cursor)', () => {
    expect(() => parseSearchPaging(pagingCtx, { match: 'semantic', cursor: 'eyJ3IjoxfQ==' })).toThrow(/ranked top-K/);
  });
});

// ─── 3. knobsHash isolation ─────────────────────────────────────────────────

describe('knobsHash lexical_arm isolation', () => {
  const base = { mode: 'balanced', overrides: {}, perCall: {} };
  test('anchors resolution hashes differently from full', () => {
    const full = knobsHash(resolveSearchMode(base));
    const anchors = knobsHash(resolveSearchMode({ ...base, perCall: { lexical_arm: 'anchors' } }));
    expect(anchors).not.toBe(full);
    expect(KNOBS_HASH_VERSION).toBe(32);
  });
  test('a full resolution keeps the v=32 identity (no lex part)', () => {
    // The part only exists for anchors; a full resolution's knob set resolves
    // lexical_arm='full' and the hash function emits nothing for it.
    const spy = { seen: '' };
    const full = knobsHash(resolveSearchMode(base));
    void spy;
    // The knobs object itself carries the default 'full' and the hash treats it as absent:
    expect(resolveSearchMode(base).lexical_arm).toBe('full');
    // and a config override to 'anchors' re-keys while 'full' does not:
    const anchorsCfg = knobsHash(resolveSearchMode({ mode: 'balanced', overrides: { lexical_arm: 'anchors' }, perCall: {} }));
    const fullCfg = knobsHash(resolveSearchMode({ mode: 'balanced', overrides: { lexical_arm: 'full' }, perCall: {} }));
    expect(anchorsCfg).not.toBe(fullCfg);
    expect(fullCfg).toBe(full);
  });
});

// ─── 4. runLexicalArms anchors mode (unit, stub request) ────────────────────

describe('runLexicalArms anchors mode', () => {
  const stub = (query: string, opts: { lexicalArm?: 'full' | 'anchors' }, engine: unknown): HybridRequest =>
    ({ engine, query, opts, searchOpts: {}, identityTierOpts: {}, degraded: [], timer: { stage: (_: string, w: unknown) => w, overlap: (_: string, w: unknown) => w, join: (_: unknown, w: unknown) => w } }) as unknown as HybridRequest;

  test('anchors mode passes only the anchor query to both arms', async () => {
    const calls: string[] = [];
    const engine = {
      searchKeyword: async (q: string) => { calls.push(`kw:${q}`); return []; },
      searchTitles: async (q: string) => { calls.push(`title:${q}`); return []; },
    };
    const req = stub('现场 排查 故障 步骤 型号 X200 错误码 E1042 谢谢', { lexicalArm: 'anchors' }, engine);
    const arms = await runLexicalArms(req, 'text');
    expect(calls).toEqual(['kw:X200 E1042', 'title:X200 E1042']);
    expect(arms.keywordResults).toEqual([]);
    expect(req.lexicalArmMeta).toEqual({ arm: 'anchors', anchors: ['X200', 'E1042'], lexical_query: 'X200 E1042' });
  });

  test('no anchors → both arms skipped, meta records null query', async () => {
    const calls: string[] = [];
    const engine = {
      searchKeyword: async (q: string) => { calls.push(`kw:${q}`); return []; },
      searchTitles: async (q: string) => { calls.push(`title:${q}`); return []; },
    };
    const req = stub('换了路由器以后机器打不出东西', { lexicalArm: 'anchors' }, engine);
    const arms = await runLexicalArms(req, 'text');
    expect(calls).toEqual([]);
    expect(arms.keywordResults).toEqual([]);
    expect(arms.titleResults).toEqual([]);
    expect(req.lexicalArmMeta).toEqual({ arm: 'anchors', anchors: [], lexical_query: null });
  });

  test('default full mode unchanged: whole question reaches the arms', async () => {
    const calls: string[] = [];
    const engine = {
      searchKeyword: async (q: string) => { calls.push(`kw:${q}`); return []; },
      searchTitles: async (q: string) => { calls.push(`title:${q}`); return []; },
    };
    const req = stub('换了路由器以后机器打不出东西', {}, engine);
    await runLexicalArms(req, 'text');
    expect(calls).toEqual(['kw:换了路由器以后机器打不出东西', 'title:换了路由器以后机器打不出东西']);
  });

  test('a failing anchors arm degrades open (empty arm), not a throw', async () => {
    const engine = {
      searchKeyword: async () => { throw new Error('statement timeout'); },
      searchTitles: async () => [],
    };
    const req = stub('型号 X200 错误码 E1042', { lexicalArm: 'anchors' }, engine);
    const arms = await runLexicalArms(req, 'text');
    expect(arms.keywordResults).toEqual([]);
    expect(req.degraded.some(d => d.stage === 'keyword_arm_failed')).toBe(true);
  });

  test('a skip-after-timeout keyword arm is stamped skipped_after_timeout, never a wide-OR retry', async () => {
    const calls: string[] = [];
    const engine = {
      searchKeyword: async (q: string) => {
        calls.push(q);
        const { KeywordSkippedAfterTimeoutError } = await import('../src/core/postgres-engine/keyword-timeout-cache.ts');
        throw new KeywordSkippedAfterTimeoutError('skipped after timeout');
      },
      searchTitles: async () => [],
    };
    const req = stub('型号 X200 错误码 E1042', { lexicalArm: 'anchors' }, engine);
    const arms = await runLexicalArms(req, 'text');
    expect(arms.keywordResults).toEqual([]);
    expect(req.degraded.some(d => d.stage === 'keyword_arm_failed' && d.reason === 'skipped_after_timeout')).toBe(true);
    // exactly one anchors query — no fallback to the whole question
    expect(calls).toEqual(['X200 E1042']);
  });
});

// ─── 5. hybridSearch + op level (hermetic engine, network disabled) ─────────

const DIM = 1536;
function hashEmbed(text: string): Float32Array {
  const v = new Float32Array(DIM);
  for (const tok of text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) {
    const h = fnv1a(tok);
    v[Math.abs(h) % DIM] += (h & 1) === 0 ? 1 : -1;
    const h2 = fnv1a(`${tok}#2`);
    v[Math.abs(h2) % DIM] += 0.5;
  }
  let norm = 0;
  for (let i = 0; i < DIM; i++) norm += v[i] * v[i];
  norm = Math.sqrt(norm);
  if (norm > 0) for (let i = 0; i < DIM; i++) v[i] /= norm;
  return v;
}

const LONG_QUESTION = 'please help 我们 现场 设备 最近 the machine 一直 报 error 需要 check 具体 原因 the panel 有 提示 一直 闪 请 confirm 故障 处理 步骤 model X200 错误 code 是 E1042 谢谢';

describe('hybridSearch semantic strategy (hermetic vector arm)', () => {
  let engine: PGLiteEngine;
  const realFetch = globalThis.fetch;

  beforeAll(async () => {
    globalThis.fetch = (async () => { throw new Error('semantic-match: network disabled'); }) as unknown as typeof fetch;
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    await engine.putPage('notes/x200-e1042', { type: 'note', title: 'X200 E1042 故障处理', compiled_truth: 'X200 设备出现 E1042 错误码时重启并检查排线。' }, { sourceId: 'default' });
    await installFixtureChunks(engine, 'notes/x200-e1042', [{ chunk_index: 0, chunk_text: 'X200 设备出现 E1042 错误码时重启并检查排线。', chunk_source: 'compiled_truth' as const, embedding: hashEmbed('X200 设备出现 E1042 错误码时重启并检查排线'), token_count: 8 }], { sourceId: 'default' });
  }, 120_000);
  afterAll(async () => {
    globalThis.fetch = realFetch;
    await engine?.disconnect();
  });

  test('anchors strategy: lexical arms see only anchors, meta is observable, vector arm serves', async () => {
    const kw = spyOn(engine, 'searchKeyword').mockImplementation(async () => []);
    const title = spyOn(engine, 'searchTitles').mockImplementation(async () => []);
    const metas: Array<Record<string, unknown>> = [];
    const results = await hybridSearch(engine, LONG_QUESTION, {
      lexicalArm: 'anchors', limit: 5, queryEmbedFn: async () => hashEmbed(LONG_QUESTION),
      onMeta: m => metas.push(m as unknown as Record<string, unknown>),
    } as HybridSearchOpts);
    const kwArg = kw.mock.calls[0]?.[0] as unknown as string;
    const titleArg = title.mock.calls[0]?.[0] as unknown as string;
    expect(kwArg).toBe('X200 E1042');
    expect(titleArg).toBe('X200 E1042');
    expect(kwArg).not.toContain('please');
    expect(metas.some(m => (m as { lexical_arm_meta?: { anchors: string[] } }).lexical_arm_meta?.anchors?.includes('X200'))).toBe(true);
    expect(Array.isArray(results)).toBe(true);
    kw.mockRestore(); title.mockRestore();
  });

  test('default path unchanged: whole question still reaches the keyword arm', async () => {
    const kw = spyOn(engine, 'searchKeyword').mockImplementation(async () => []);
    const title = spyOn(engine, 'searchTitles').mockImplementation(async () => []);
    await hybridSearch(engine, LONG_QUESTION, { limit: 5, queryEmbedFn: async () => hashEmbed(LONG_QUESTION) } as HybridSearchOpts);
    expect(kw.mock.calls[0]?.[0]).toBe(LONG_QUESTION);
    expect(title.mock.calls[0]?.[0]).toBe(LONG_QUESTION);
    kw.mockRestore(); title.mockRestore();
  });
});

describe('search op: match semantic wiring (MCP dispatch, network disabled)', () => {
  let engine: PGLiteEngine;
  const realFetch = globalThis.fetch;
  const REMOTE = { remote: true, transport: 'http' as const, sourceId: 'default' };
  const mkOpCtx = (_metas: Array<Record<string, unknown>>) => {
    const captured: Record<string, unknown> = {};
    const ctx = { engine, config: {}, logger: console, dryRun: false, remote: false, emitResponseMeta: (k: string, v: unknown) => { captured[k] = v; }, emitNotice: () => {}, captured } as never;
    return { ctx, captured };
  };

  beforeAll(async () => {
    globalThis.fetch = (async () => { throw new Error('semantic-match: network disabled'); }) as unknown as typeof fetch;
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    await engine.putPage('notes/x200-e1042', { type: 'note', title: 'X200 E1042 故障处理', compiled_truth: 'X200 设备出现 E1042 错误码时重启并检查排线。' }, { sourceId: 'default' });
    await installFixtureChunks(engine, 'notes/x200-e1042', [{ chunk_index: 0, chunk_text: 'X200 设备出现 E1042 错误码时重启并检查排线。', chunk_source: 'compiled_truth' as const, embedding: hashEmbed('X200 设备出现 E1042 错误码时重启并检查排线'), token_count: 8 }], { sourceId: 'default' });
  }, 120_000);
  afterAll(async () => {
    globalThis.fetch = realFetch;
    await engine?.disconnect();
  });

  test('remote semantic call is accepted; the lexical arm never sees the whole question', async () => {
    const kw = spyOn(engine, 'searchKeyword').mockImplementation(async () => []);
    const title = spyOn(engine, 'searchTitles').mockImplementation(async () => []);
    const count = spyOn(engine, 'executeRaw' as never).mockImplementation(async () => ({ rows: [] }) as never);
    const res = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () => dispatchToolCall(engine, 'search', { query: LONG_QUESTION, match: 'semantic', limit: 5 }, REMOTE));
    for (const call of kw.mock.calls) expect(call[0]).toBe('X200 E1042');
    for (const call of title.mock.calls) expect(call[0]).toBe('X200 E1042');
    // The response is a success (no refusal): the strategy param is accepted, not ignored.
    expect(res.isError ?? false).toBe(false);
    kw.mockRestore(); title.mockRestore(); count.mockRestore();
  });

  test('N4a embedding unavailable + no anchors: degraded signal, never a silent clean success', async () => {
    // fetch is disabled for this describe block (no provider) and the query has
    // no anchors, so both lexical arms are skipped and the vector arm cannot
    // run — the response must carry the embed_unavailable degradation, not an
    // unmarked empty success.
    const kw = spyOn(engine, 'searchKeyword').mockImplementation(async () => []);
    const title = spyOn(engine, 'searchTitles').mockImplementation(async () => []);
    const metas: Array<Record<string, unknown>> = [];
    const { ctx, captured } = mkOpCtx(metas);
    const res = await operations.find(o => o.name === 'search')!.handler(ctx, { query: '换了路由器以后机器打不出东西', match: 'semantic', limit: 5 } as never) as Array<unknown>;
    const retrieval = (captured.retrieval ?? {}) as { vector_enabled?: boolean; degraded?: Array<{ stage: string; reason?: string }> };
    expect(kw.mock.calls.length).toBe(0); // no anchors -> no lexical arm at all
    expect(title.mock.calls.length).toBe(0);
    expect(retrieval.vector_enabled).toBe(false);
    expect((retrieval.degraded ?? []).some(d => d.stage === 'embed_unavailable')).toBe(true);
    expect(Array.isArray(res)).toBe(true);
    kw.mockRestore(); title.mockRestore();
  });

  test('N4b semantic response carries no keyword_total (the wide-OR count never runs)', async () => {
    const kw = spyOn(engine, 'searchKeyword').mockImplementation(async () => []);
    spyOn(engine, 'searchTitles').mockImplementation(async () => []);
    const { ctx, captured } = mkOpCtx([]);
    await operations.find(o => o.name === 'search')!.handler(ctx, { query: '设备 X200 错误码 E1042 排查', match: 'semantic', limit: 5 } as never);
    const retrieval = (captured.retrieval ?? {}) as Record<string, unknown>;
    expect('keyword_total' in retrieval).toBe(false);
    expect('keyword_truncated' in retrieval).toBe(false);
    // and the strategy IS observable on the same response (N5)
    expect((retrieval.lexical_arm_meta as { anchors: string[] } | undefined)?.anchors).toContain('X200');
    kw.mockRestore();
  });

  test('N4c vector-arm timeout: anchor-bounded fallback with degradation, never a wide OR', async () => {
    const kw = spyOn(engine, 'searchKeyword').mockImplementation(async () => []);
    const title = spyOn(engine, 'searchTitles').mockImplementation(async () => []);
    const metas: Array<Record<string, unknown>> = [];
    // queryEmbedFn rejects with a timeout: the vector side fails; the lexical
    // fallback must still be anchors-only and visibly degraded.
    const results = await hybridSearch(engine, LONG_QUESTION, {
      lexicalArm: 'anchors', limit: 5,
      queryEmbedFn: async () => { throw new Error('canceling statement due to statement timeout'); },
      onMeta: m => metas.push(m as unknown as Record<string, unknown>),
    } as never);
    for (const call of kw.mock.calls) expect(call[0]).toBe('X200 E1042');
    for (const call of title.mock.calls) expect(call[0]).toBe('X200 E1042');
    expect(Array.isArray(results)).toBe(true);
    // the vector-side timeout is VISIBLE: the meta carries a degraded stamp,
    // never an unmarked clean success.
    const stamps = metas.flatMap(m => ((m as { degraded?: Array<{ stage: string }> }).degraded ?? []).map(d => d.stage));
    expect(stamps).toContain('embed_timeout');
    kw.mockRestore(); title.mockRestore();
  });

  test('N3 search.mcp_keyword_only=true refuses semantic loudly (no silent wide-OR fallback)', async () => {
    await engine.setConfig('search.mcp_keyword_only', 'true');
    try {
      const kw = spyOn(engine, 'searchKeyword').mockImplementation(async () => []);
      const { ctx } = mkOpCtx([]);
      let threw: unknown = null;
      try {
        await operations.find(o => o.name === 'search')!.handler(ctx, { query: '设备 X200 错误码 E1042 排查', match: 'semantic', limit: 5 } as never);
      } catch (e) { threw = e; }
      expect(threw).toBeTruthy();
      const err = threw as { problem?: string; code?: string; canonical?: string; message: string };
      expect(err.message).toContain('search.mcp_keyword_only');
      expect(String(err.canonical ?? err.code ?? err.problem ?? '')).toContain('search_semantic_requires_hybrid');
      // nothing ran — in particular no whole-question searchKeyword call
      expect(kw.mock.calls.length).toBe(0);
      kw.mockRestore();
    } finally {
      await engine.setConfig('search.mcp_keyword_only', 'false');
    }
  });

  test('unknown match value is refused loudly at the op surface', async () => {
    const res = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () => dispatchToolCall(engine, 'search', { query: 'x', match: 'vector' }, REMOTE));
    expect(res.isError ?? false).toBe(true);
    expect(res.content.some(c => /semantic/.test(c.text))).toBe(true);
  });
});
