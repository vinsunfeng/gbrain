/**
 * UDKB-266 (root 13532/13539/13549): SAFE correlation metadata for a failed
 * statement, shared by the bounded path (bounded-statement.ts) and the
 * UNBOUNDED path (engine executeRaw legs that run without a timeout — their
 * native budget is preserved unchanged; this only annotates the error at the
 * boundary). Frozen errors and non-object throws are left untouched; the
 * first annotation wins; the one-line safe summary is appended to `message`
 * for message-only consumers. `sqlstate` accepts only a valid 5-character
 * SQLSTATE. No SQL text, parameters, result rows or secrets ride along.
 */
export interface StatementCorrelation {
  label: string | undefined;
  phase: string;
  timeout_ms_requested: number | null;
  timeout_ms_applied: number | null;
  pool_wait_ms: number | null;
  sql_elapsed_ms: number | null;
  sqlstate: string | null;
  signal_aborted: boolean;
}

export function annotateStatementError(reason: unknown, bs: StatementCorrelation & { driverCode?: string | null }): void {
  const dc = bs.driverCode ?? null;
  if (dc && /^[0-9A-Z]{5}$/.test(dc)) bs = { ...bs, sqlstate: dc };
  if (!reason || typeof reason !== 'object') return;
  const target = reason as { boundedStatement?: unknown; message?: unknown };
  if (target.boundedStatement !== undefined) return;
  const line = ` [bounded ${[
    bs.label ? `label=${bs.label}` : null,
    `phase=${bs.phase}`,
    bs.timeout_ms_applied !== null ? `applied=${bs.timeout_ms_applied}ms` : null,
    bs.pool_wait_ms !== null ? `pool=${bs.pool_wait_ms}ms` : null,
    bs.sql_elapsed_ms !== null ? `sql=${bs.sql_elapsed_ms}ms` : null,
    bs.sqlstate ? `state=${bs.sqlstate}` : null,
    bs.signal_aborted ? 'aborted' : null,
  ].filter(Boolean).join(' ')}]`;
  try {
    target.boundedStatement = { ...bs, label: bs.label ?? null };
    if (typeof target.message === 'string' && !target.message.includes('[bounded ')) {
      target.message = target.message + line;
    }
  } catch { /* frozen or sealed error: leave untouched */ }
}

/**
 * Wrap ONE unbounded statement leg: on rejection, annotate with the ALS
 * consumer label and the measured elapsed time — the native budget, pool
 * behavior and error are otherwise untouched (rethrown verbatim).
 */
export async function withUnboundedStatementCorrelation<T>(
  label: string | undefined, fn: () => Promise<T>,
): Promise<T> {
  const started = Date.now();
  try {
    return await fn();
  } catch (reason: unknown) {
    const code = (reason as { code?: unknown })?.code;
    annotateStatementError(reason, {
      label,
      phase: 'unbounded',
      timeout_ms_requested: null,
      timeout_ms_applied: null,
      pool_wait_ms: null,
      sql_elapsed_ms: Date.now() - started,
      sqlstate: typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code) ? code : null,
      signal_aborted: false,
    });
    throw reason;
  }
}
