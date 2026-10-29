/**
 * UDKB-300 (local overlay, match:"semantic") — literal anchor extraction.
 *
 * A literal anchor is a bounded, rule-extracted token from the caller's
 * original question that must survive verbatim into the lexical recall arm:
 * product/model codes, error codes (letter+digit mixes) and domain names.
 * Everything else in a long natural-language question is semantic input for
 * the vector arm — the `match:"semantic"` strategy must never expand the
 * whole question back into the wide-OR keyword shape (#5989 C3 family).
 *
 * Pure and deterministic: no provider calls, no config reads, no LLM. A
 * query with no anchors returns [] and the strategy skips the lexical arm
 * entirely (vector recall alone), which is the documented posture for
 * pure-CJK questions: CJK tokens have no bounded rule here and must not be
 * guessed into anchors.
 *
 * Anchors are capped: only the first MAX_ANCHORS distinct matches feed the
 * lexical arm, so the arm's own term fan-out stays bounded regardless of
 * question length.
 */

/** Hard cap on anchors fed to the lexical arm (bounded recall fan-out). */
export const MAX_ANCHORS = 8;

/**
 * A letter+digit mixed token: X200, E1042, MX4200, 4K60 … but NOT pure
 * numbers (years, counts, HTTP codes like 401 — common short tokens with no
 * discriminative power) and NOT pure words (every noun would qualify).
 * Requires the token to contain at least one ASCII letter AND one digit.
 */
const MIXED_ALNUM_CODE = /[A-Za-z][A-Za-z0-9]*[0-9][A-Za-z0-9]*|[0-9][0-9A-Za-z]*[A-Za-z][0-9A-Za-z]*/g;

/** A dotted domain name: example.com, cdn.example.co.uk … (no scheme). */
const DOMAIN = /\b(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,24}\b/gi;

/** Minimum/maximum token length — guards against noise like "a1" or hex blobs. */
const MIN_CODE_LEN = 3;
const MAX_CODE_LEN = 24;

/**
 * Extract the literal anchors of a question, in first-appearance order,
 * deduplicated case-insensitively (kept in original casing), capped at
 * MAX_ANCHORS. Domains sort after codes only in the sense that they are
 * appended after the code scan; within each rule, first appearance wins.
 */
export function extractLiteralAnchors(query: string): string[] {
  if (typeof query !== 'string' || query.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (token: string): void => {
    if (out.length >= MAX_ANCHORS) return;
    const key = token.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(token);
  };
  for (const m of query.matchAll(MIXED_ALNUM_CODE)) {
    const token = m[0];
    if (token.length < MIN_CODE_LEN || token.length > MAX_CODE_LEN) continue;
    push(token);
  }
  for (const m of query.matchAll(DOMAIN)) {
    push(m[0].toLowerCase());
  }
  return out;
}

/** The lexical recall arm's query under the semantic strategy: anchors joined by a space (the engine's own AND/OR semantics apply). */
export function anchorLexicalQuery(anchors: readonly string[]): string {
  return anchors.join(' ');
}
