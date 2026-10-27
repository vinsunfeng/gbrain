import type { Recipe } from '../types.ts';

/**
 * UDKB-251: self-hosted SystemOne decision endpoints (Ollama ≥0.35.1 decision
 * models, e.g. clef-flash) over the SAME wire adapter as the hosted typesafe
 * recipe (decide/providers/typesafe.ts — POST /v1/systemone, choice/noul/
 * score). Decide-only by design: Ollama 0.40.3 has no rerank route and this
 * recipe's models are decision models (a clef-flash chat request is rejected
 * server-side — verified 2026-10-11), so no chat/embedding/reranker
 * touchpoint is declared. Models are user-managed tags (open list, the
 * llama-server-reranker pattern): whatever `ollama show <tag>` lists under
 * capabilities "decision". No API key: Ollama runs unauthenticated locally.
 */
export const ollamaSystemone: Recipe = {
  id: 'ollama-systemone',
  name: 'Ollama SystemOne (decision, local)',
  tier: 'openai-compat',
  implementation: 'openai-compatible',
  base_url_default: 'http://localhost:11434/v1',
  auth_env: {
    required: [],
    optional: ['OLLAMA_SYSTEMONE_BASE_URL'],
    setup_url: 'https://docs.ollama.com/capabilities/decision',
  },
  touchpoints: {
    decide: {
      models: [], // user-provided; any Ollama tag whose capabilities include decision
      default_model: 'clef-flash',
      aliases: [],
      path: '/systemone',
      wire_format: 'typesafe-systemone',
      // UDKB-251: the endpoint caps the serialized state+questions TEXT at
      // 64 KiB (Ollama routes.go) — far below the generic 1 MB. The runner
      // splits sys-lane batches to 48 KiB bodies (decide/index.ts); this
      // declared cap is the final preflight backstop.
      max_payload_bytes: 49_152,
      max_request_tokens: 64_000,
      // UDKB-251 (paid #12324 A2/A4): judged top-K capacity. K=3 by the
      // conservative MEASURED rate (570 tok/s real batch; ~3.7k tok/candidate):
      // 3 candidates ~= 11k tok ~= 19s < the ~25s post-wait deadline. The
      // unjudged tail is kept in place and is an EXPLICIT, receipted coverage
      // gap — not a safety PASS.
      max_candidates: 3,
      max_state_question_tokens: 32_000,
      cost_per_1m_tokens_usd: 0, // local inference
      price_last_verified: '2026-10-11',
    },
  },
  setup_hint:
    'Ollama ≥0.35.1 with a decision model (capabilities list "decision", e.g. ' +
    '`ollama pull clef-flash`), then `gbrain config set decide.provider ' +
    'sys:ollama-systemone:<tag>` and `gbrain config set ' +
    'provider_base_urls.ollama-systemone http://<host>:11434/v1`.',
};
