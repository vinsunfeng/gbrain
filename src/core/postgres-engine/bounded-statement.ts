/**
 * #6278: `executeRaw` with `timeoutMs` on Postgres. The session's
 * `statement_timeout` is a startup parameter a transaction-mode pooler drops,
 * so a preparation read outside the publication transaction had no
 * server-side bound and a relation lock held elsewhere pinned its connection
 * for as long as the lock lasted. A reserved connection runs `BEGIN; SET LOCAL
 * statement_timeout` (`BEGIN READ WRITE`, #7183), the statement and `COMMIT` as one pipelined round trip:
 * the pooler pins the transaction to one server connection, `SET LOCAL` ends
 * with it, and a statement past the bound ends server-side with 57014 (a lock
 * wait counts toward it). `COMMIT` after a failed statement is a rollback,
 * never an error of its own. `signal` covers only the wait for a free
 * connection (a saturated pool must not hold the bound off); the statement
 * itself ends at the bound, never by a cancel request. With `deadlineAt` the
 * bound is the time left after the connection was reserved (#6696 B1).
 *
 * `jitOff` adds `SET LOCAL jit = off` to the same envelope (see
 * jit-off-statement.ts). Without `timeoutMs` there is no bound, and a
 * signalled statement runs through `run` (the engine's `runUnsafe`), so
 * `signal` still cancels it in flight as it would a plain `executeRaw`; its
 * `COMMIT` follows the statement instead of riding in the same round trip.
 */
import type postgres from '#postgres';
import { reserveWithCancellation } from './cancellation.ts';
import { statementOrigin } from './statement-origin.ts';
import { annotateStatementError, type StatementCorrelation } from './statement-annotate.ts';
import { READ_WRITE_BEGIN } from './read-write-transactions.ts';

type Sql = ReturnType<typeof postgres>;
export type RunStatement = <T>(conn: Sql, sql: string, params: unknown[] | undefined, opts: { signal?: AbortSignal; prepare?: boolean }) => Promise<T[]>;

// engine-sql-ok: transaction control around a caller's statement (BEGIN / SET LOCAL statement_timeout / SET LOCAL jit / COMMIT), no storage-domain SQL
export async function runBoundedStatement<T>(conn: Sql, sql: string, params: unknown[] | undefined,
  opts: { timeoutMs?: number; deadlineAt?: number; signal?: AbortSignal; jitOff?: boolean; prepare?: boolean }, onReserved: () => void, run?: RunStatement): Promise<T[]> {
  // UDKB-266 (root 13539): the consumer label rides the native ALS context
  // (same shape as admission-origin); an explicit opts.label wins. Safe
  // charset only — a label never carries SQL text or parameters.
  const rawLabel = (opts as { label?: unknown }).label ?? statementOrigin();
  const label = typeof rawLabel === 'string' && /^[A-Za-z0-9_:.#\/ -]{0,120}$/.test(rawLabel) ? rawLabel : undefined;
  const poolWaitStarted = Date.now();
  // the pool wait is INSIDE the annotation scope: its timeout/cancellation
  // gets the same correlation metadata with phase='pool_wait'
  let reserved: Awaited<ReturnType<typeof conn.reserve>>;
  try {
    reserved = opts.signal ? await reserveWithCancellation(reserve => conn.reserve(reserve), opts.signal) : await conn.reserve();
  } catch (e: unknown) {
    annotateStatementError(e, {
      label, phase: 'pool_wait',
      timeout_ms_requested: opts.timeoutMs ?? null, timeout_ms_applied: null,
      pool_wait_ms: Date.now() - poolWaitStarted, sql_elapsed_ms: null,
      sqlstate: null, signal_aborted: opts.signal?.aborted ?? false,
    } satisfies StatementCorrelation);
    throw e;
  }
  const poolWaitMs = Date.now() - poolWaitStarted;
  onReserved();
  const settings = opts.jitOff ? ['SET LOCAL jit = off'] : [];
  let appliedTimeoutMs: number | undefined;
  if (opts.timeoutMs !== undefined) {
    // #6696 B1: an absolute deadline is re-read after the pool wait, so time spent waiting for a connection is not granted again.
    const ms = Math.max(1, Math.ceil(opts.deadlineAt !== undefined ? Math.min(opts.timeoutMs, opts.deadlineAt - Date.now()) : opts.timeoutMs));
    appliedTimeoutMs = ms;
    settings.push(`SET LOCAL statement_timeout = ${ms}`);
  }
  const sqlStarted = Date.now();
  try {
    const open = reserved.unsafe([READ_WRITE_BEGIN, ...settings].join('; ')).simple().execute();
    // A cancellable statement is issued through `run`, which awaits the query and so enqueues it a microtask
    // later than `execute()` would: COMMIT then waits for it to settle instead of being pipelined ahead of it.
    const cancellable = opts.timeoutMs === undefined && opts.signal && run;
    const read = cancellable
      ? (async () => run<T>(reserved as unknown as Sql, sql, params, { signal: opts.signal, prepare: opts.prepare }))()
      : reserved.unsafe(sql, params as Parameters<typeof reserved.unsafe>[1], { prepare: opts.prepare ?? true }).execute();
    const commit = () => reserved.unsafe('COMMIT').execute();
    const close = cancellable ? read.then(commit, commit) : commit();
    const settled = await Promise.allSettled([open, read, close]);
    for (const outcome of settled) if (outcome.status === 'rejected') {
      // UDKB-266 (root 13532/13539): SAFE correlation metadata on the thrown
      // error — label/phase, pool wait vs SQL elapsed, the APPLIED (clipped)
      // timeout, a validated 5-character SQLSTATE. No SQL text, parameters,
      // result rows or secrets. The metadata is ALSO appended to `message`
      // (one bounded safe line) because several consumers serialize only the
      // message — field loss there must not lose the correlation.
      const reason = outcome.reason as { code?: unknown };
      annotateStatementError(reason, {
        label, phase: 'sql',
        timeout_ms_requested: opts.timeoutMs ?? null,
        timeout_ms_applied: appliedTimeoutMs ?? null,
        pool_wait_ms: poolWaitMs,
        sql_elapsed_ms: Date.now() - sqlStarted,
        sqlstate: null,
        signal_aborted: opts.signal?.aborted ?? false,
        driverCode: typeof (reason as { code?: unknown }).code === 'string' ? (reason as { code: string }).code : null,
      });
      throw reason;
    }
    return (settled[1] as PromiseFulfilledResult<unknown>).value as T[];
  } finally {
    reserved.release();
  }
}
