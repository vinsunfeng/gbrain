/**
 * UDKB-295 think opt-in — the runThink-level arm, ISOLATED as a serial file
 * (review N8b): in the full `test/think*.test.ts` family run a predecessor
 * file leaves module-registry state (a stale mocked runThink shape — 8 keys,
 * no diagnostics; not a code path in this tree) that fails this arm while
 * every standalone and pairwise run is green. Serial files run in bun's
 * isolated serial phase; the authoritative runThink-level evidence is the
 * isolated real-path receipt (taskscripts/u295/optin-verify/OPTIN-VERIFY.json).
 *
 * Also covers review N5b: the decide.ts abstain result carries the opt-in
 * retrieval diagnostics.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runThink } from '../src/core/think/index.ts';
import { thinkAbstainResult } from '../src/core/think/decide.ts';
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
beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  await engine.putPage('notes/x200-e1042', { type: 'note', title: 'X200 E1042 故障处理', compiled_truth: 'X200 设备出现 E1042 错误码时重启并检查排线。' }, { sourceId: 'default' });
  await installFixtureChunks(engine, 'notes/x200-e1042', [{ chunk_index: 0, chunk_text: 'X200 设备出现 E1042 错误码时重启并检查排线。', chunk_source: 'compiled_truth' as const, embedding: hashEmbed('X200 设备出现 E1042 错误码时重启并检查排线'), token_count: 8 }], { sourceId: 'default' });
}, 120_000);
afterAll(async () => { await engine?.disconnect(); });

describe('runThink opt-in (serial, isolated)', () => {
  test('semantic surfaces diagnostics.retrieval on the caller-facing result (stub client pins synthesis)', async () => {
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
    } as never) as { diagnostics?: { retrieval?: { strategy: string; lexical_arm_meta?: { anchors: string[] } } } };
    expect(res.diagnostics?.retrieval?.strategy).toBe('semantic');
    expect(res.diagnostics?.retrieval?.lexical_arm_meta?.anchors).toEqual(['X200', 'E1042']);
  });
});

describe('thinkAbstainResult carries opt-in retrieval (N5b)', () => {
  test('abstain result diagnostics include retrieval when gather had it', () => {
    const gather = {
      pages: [], takes: [], graphSlugs: [],
      diagnostics: {
        pagesFromHybrid: 0, takesFromKeyword: 0, takesFromVector: 0, graphHits: 0,
        retrieval: { strategy: 'semantic' as const, lexical_arm_meta: { arm: 'anchors' as const, anchors: ['X200', 'E1042'], lexical_query: 'X200 E1042' } },
      },
    };
    const res = thinkAbstainResult('q', gather as never, 'm', [], { verdict: 'no_evidence', probability: 0.9 } as never);
    expect(res.diagnostics.retrieval?.strategy).toBe('semantic');
    expect(res.diagnostics.retrieval?.lexical_arm_meta?.anchors).toEqual(['X200', 'E1042']);
  });
  test('abstain result omits retrieval when gather did not (default contract)', () => {
    const gather = { pages: [], takes: [], graphSlugs: [], diagnostics: { pagesFromHybrid: 0, takesFromKeyword: 0, takesFromVector: 0, graphHits: 0 } };
    const res = thinkAbstainResult('q', gather as never, 'm', [], { verdict: 'no_evidence', probability: 0.9 } as never);
    expect(res.diagnostics.retrieval).toBeUndefined();
  });
});
