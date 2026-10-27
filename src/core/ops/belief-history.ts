/**
 * UDKB-279 (E1/E2, review 15420 §1-2/§10): `belief_history_page` — thin,
 * read-only, permission-bound exposure of the native keyset pager
 * `readBeliefHistoryPage`. No new table/cursor-ACK/writes/client SQL.
 *
 * 15420 fixes over v1:
 *  - REGISTERED: this file exports the cluster; operations.ts gains the
 *    one-line spread (see operations-belief-history.diff).
 *  - coverage boundary uses the NATIVE interval semantics
 *    (latestCoverage-equivalent): 'active' (coverage.started, walk may be
 *    open), 'stopped' (explicitly stopped -> not_recorded), else
 *    'not_recorded' (never enabled). An enabled interval reports
 *    coverage_from (the started event's recorded_at), scope (the baseline
 *    walk's slug glob, null = source-wide), and the CURRENT INCARNATION so
 *    consumers can detect incarnation changes (E4 #10).
 *  - subjects outside a scoped interval's baseline glob are reported per
 *    row as `within_scope: false` so machine readers never treat a scoped
 *    interval as source-level coverage (15420 #3 consumer side).
 */
import type { Operation, OperationContext, ParamDef } from './contract.ts';
import { MIN_TRUST_PARAM } from '../eligibility/policy.ts';
import { opError } from './contract.ts';
import { assertExplicitSourceLive, federatedSearchScope, parseSourceIdParam } from './context.ts';
import { readBeliefHistoryPage } from '../belief/history.ts';

const AFTER_ID_PARAM: ParamDef = { type: 'number', description: 'Strictly-greater keyset cursor from a previous page (id of the last row returned).' };
const BEFORE_ID_PARAM: ParamDef = { type: 'number', description: 'Window upper bound (exclusive) for bounded replays.' };

async function beliefHistoryPage(ctx: OperationContext, p: Record<string, unknown>): Promise<unknown> {
  const op = 'belief_history_page';
  const sourceIdParam = parseSourceIdParam(p.source_id, op, {});
  if (typeof sourceIdParam !== 'string' || !sourceIdParam) {
    throw opError('invalid_params', `${op}: source_id is required (belief history is per source incarnation).`, 'Pass the exact source_id whose ledger you page.');
  }
  const scope = federatedSearchScope(ctx, sourceIdParam);
  if (!scope.sourceId || scope.sourceId !== sourceIdParam) {
    throw opError('permission_denied', `${op}: source_id ${sourceIdParam} is outside this caller\'s granted sources.`, 'Belief history is bound to the caller\'s own sources.');
  }
  await assertExplicitSourceLive(ctx, sourceIdParam);
  // Native coverage interval semantics (latestCoverage shape), plus scope:
  // the newest coverage event other than coverage.restored.
  const [row] = await ctx.engine.executeRaw<{ event_type: string; recorded_at: string; scope: string | null; incarnation: string }>(
    `SELECT e.event_type, e.recorded_at::text AS recorded_at, e.cause->>'scope' AS scope, s.incarnation::text AS incarnation
       FROM belief_events e JOIN sources s ON s.id = e.source_id AND s.incarnation = e.source_incarnation
      WHERE e.source_id = $1 AND e.subject_kind = 'coverage' AND e.event_type <> 'coverage.restored'
      ORDER BY e.id DESC LIMIT 1`, [sourceIdParam]);
  if (!row || row.event_type === 'coverage.stopped') {
    return { source_id: sourceIdParam, coverage: 'not_recorded', rows: [], scanned: 0, last_scanned_id: null,
      note: 'No active coverage interval; empty is not evidence of no changes before recording started.' };
  }
  const glob = row.scope ?? null;
  const withinScope = (slug: string | null | undefined) => !glob || (typeof slug === 'string' && slugLike(slug, glob));
  if (p.subject_keys !== undefined && !Array.isArray(p.subject_keys)) {
    throw opError('invalid_params', `${op}: subject_keys must be an array.`, 'Pass subject_keys as an array of subject-key strings.');
  }
  // UDKB-280: the registry schema carries these as 'number' (442 ParamDef
  // union), but the original 279 parameter face is INTEGER — a fractional
  // cursor or limit must refuse with typed invalid_params instead of
  // reaching SQL, where the native face only clamps bounds (min/max, no
  // floor). Sign/range semantics stay the native clamp's job.
  for (const k of ['after_id', 'before_id', 'limit'] as const) {
    const v = p[k];
    if (typeof v === 'number' && !Number.isInteger(v)) {
      throw opError('invalid_params', `${op}: ${k} must be an integer.`,
        `Pass ${k} as an integer${k === 'limit' ? ' page size' : ' id cursor'}; fractional values are refused.`);
    }
  }
  const page = await readBeliefHistoryPage(ctx.engine, {
    sourceId: sourceIdParam,
    remote: ctx.remote !== false,
    slug: typeof p.slug === 'string' && p.slug ? p.slug : undefined,
    subjectKey: typeof p.subject_key === 'string' && p.subject_key ? p.subject_key : undefined,
    subjectKeys: Array.isArray(p.subject_keys) ? p.subject_keys.map(String) : undefined,
    afterId: typeof p.after_id === 'number' ? p.after_id : undefined,
    beforeId: typeof p.before_id === 'number' ? p.before_id : undefined,
    descending: p.descending === true,
    recordedAfter: typeof p.recorded_after === 'string' && p.recorded_after ? p.recorded_after : undefined,
    recordedUntil: typeof p.recorded_until === 'string' && p.recorded_until ? p.recorded_until : undefined,
    limit: typeof p.limit === 'number' ? p.limit : undefined,
    takesHolders: Array.isArray(p.takes_holders) ? p.takes_holders.map(String) : undefined,
  });
  return { source_id: sourceIdParam, coverage: 'active', coverage_from: row.recorded_at,
    scope: glob, incarnation: row.incarnation,
    rows: page.rows.map(r => ({ ...r, within_scope: withinScope(r.slug) })),
    scanned: page.scanned, last_scanned_id: page.lastScannedId,
    paging: { order: p.descending === true ? 'id desc' : 'id asc', note: 'scanned counts rows the remote filter removed after LIMIT; rows=0 with scanned>0 is not end-of-stream; within_scope=false rows predate or fall outside the scoped interval\'s baseline.' } };
}

/** Shell-glob match for scope reporting (same translation class as coverage.ts globToLike). */
function slugLike(slug: string, glob: string): boolean {
  const esc = glob.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\\\*/g, '.*').replace(/\\\?/g, '.');
  return new RegExp(`^${esc}$`).test(slug);
}

export const beliefHistoryOperations: Operation[] = [
  { name: 'belief_history_page',
    description: 'Read one keyset page of the belief ledger for one source incarnation (facts/takes/pages), permission-bound; native coverage interval, scope and incarnation reported per page.',
    // 15439 correction: rows.value/cause ARE stored claims (facts/takes
    // text) — 'retrieval' is the existing knowledge-read policy: the
    // canonical redactRetrievalOutput pass wraps every response path
    // (assignment rule on, uncapped) like every other knowledge read op.
    outputRedaction: 'retrieval',
    scope: 'read',
    idempotent: true,
    async handler(ctx: OperationContext, p: Record<string, unknown>) { return beliefHistoryPage(ctx, p); },
    params: {
      source_id: { type: 'string', description: 'The exact source whose belief ledger is paged (must be inside the caller\'s granted sources).' },
      slug: { type: 'string', description: 'Optional page-slug filter.' },
      subject_key: { type: 'string', description: 'Optional single subject key filter.' },
      subject_keys: { type: 'array', description: 'Optional subject-key list filter.' },
      min_trust: MIN_TRUST_PARAM,
      after_id: AFTER_ID_PARAM, before_id: BEFORE_ID_PARAM,
      descending: { type: 'boolean', description: 'Reverse id order (bounded replays).' },
      recorded_after: { type: 'string', description: 'Recorded-time lower bound (exclusive), ISO 8601.' },
      recorded_until: { type: 'string', description: 'Recorded-time upper bound (inclusive), ISO 8601.' },
      limit: { type: 'number', description: 'Page size, default 1000, clamped to 1..10000 (native clamp).' },
      takes_holders: { type: 'array', description: 'Optional take-holder filter.' },
    } },
];
