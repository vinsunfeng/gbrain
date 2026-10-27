/**
 * In-process migration helpers (v0.41.37.0 #1605).
 *
 * Why this exists: migration schema phases used to shell out to a child
 * `gbrain init --migrate-only` via `execSync`. On Windows + bun + Supabase
 * pooler, the spawned CHILD process dies with `getaddrinfo ENOTFOUND` before it
 * can connect — even though the PARENT connects fine and `env: process.env` is
 * passed. It is a bun-on-Windows child-process DNS-resolution failure, not an
 * env-propagation bug. The only robust fix is to not spawn at all: run the
 * schema bring-up IN-PROCESS. The PGLite path at v0_11_0.ts already proved the
 * pattern; this generalizes it to every engine + every schema phase.
 *
 * `runMigrateOnlyCore` is the single source of truth for "bring schema to head"
 * — `init.ts:initMigrateOnly` (the `gbrain init --migrate-only` CLI path) and
 * the migration orchestrators both call it, so the configureGateway-before-
 * initSchema fix can't drift between them.
 *
 * `runGbrainSubprocess` is the diagnostic wrapper for the REMAINING (non-schema)
 * gbrain-subprocess spawns (extract/repair/stats). It captures child stderr and
 * folds it into the thrown error so a Windows failure shows the real
 * `getaddrinfo ENOTFOUND` line instead of the bare `Command failed: ...`.
 */

import { execSync, spawnSync } from '../../core/spawn.ts';
import { resolveChildCliInvocation } from '../../core/minions/job-isolation.ts';

import { loadConfig } from '../../core/config.ts';
import { buildGatewayConfig } from '../../core/ai/build-gateway-config.ts';
import { connectMigrationEngine } from './run-engine.ts';

/** Default wall-clock guard for in-process initSchema. Matches the 600s cap
 *  the old `execSync('gbrain init --migrate-only', { timeout: 600_000 })` used,
 *  so a hung schema bring-up surfaces as a phase failure instead of wedging
 *  the whole cascade. */
export const MIGRATE_ONLY_TIMEOUT_MS = 600_000;

/** Large stderr buffer for captured subprocess output. `execSync`'s default
 *  ~1MB maxBuffer overflows on long backfills (extract/repair) and turns a
 *  successful run into a spurious failure. */
const SUBPROCESS_MAX_BUFFER = 64 * 1024 * 1024;

export interface MigrateOnlyResult {
  /** The engine kind that was brought to head ('pglite' | 'postgres'). */
  engine: string;
}

export class MigrateOnlyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MigrateOnlyError';
  }
}

/**
 * Bring the configured brain's schema to head, in-process. Mirrors what
 * `gbrain init --migrate-only` did via subprocess: configureGateway →
 * createEngine → connect → initSchema → disconnect. Idempotent (initSchema is
 * a no-op when already at head). Throws `MigrateOnlyError` on no-config or
 * timeout so callers report a failed phase rather than hanging.
 */
export async function runMigrateOnlyCore(opts?: { timeoutMs?: number }): Promise<MigrateOnlyResult> {
  const config = loadConfig();
  if (!config) {
    throw new MigrateOnlyError(
      'No brain configured. Run `gbrain init` (interactive) or `gbrain init --pglite` / `gbrain init --supabase` first.',
    );
  }

  // configureGateway BEFORE initSchema (init.ts B.3): a schema bump on a brain
  // whose file config is missing embedding fields must not fall through to
  // stale hardcoded fallbacks. loadConfig already merged env; propagate it.
  const { configureGateway } = await import('../../core/ai/gateway.ts');
  configureGateway(buildGatewayConfig(config));

  const timeoutMs = opts?.timeoutMs ?? MIGRATE_ONLY_TIMEOUT_MS;
  const { engine, close } = await connectMigrationEngine(config);
  try {
    const { runInitSchemaWithRetry } = await import('../../core/init-schema-retry.ts');
    await withTimeout(
      runInitSchemaWithRetry(engine).then(() => undefined),
      timeoutMs,
      `schema init timed out after ${Math.round(timeoutMs / 1000)}s`,
    );
  } finally {
    try { await close(); } catch { /* best-effort */ }
  }

  return { engine: config.engine };
}

/**
 * #5184: point every `gbrain` command word in a migration's shell command at
 * the CLI that is running this migration (the compiled executable, or bun plus
 * the source entrypoint), through the same `resolveChildCliInvocation` the
 * supervisor and autopilot use. A bare `gbrain` resolved from PATH can be a
 * different version, or a wrapper that sets its own GBRAIN_HOME or database
 * URL, so backfills and installs would act on another brain. When the running
 * CLI cannot be identified the command is left as written (PATH resolution).
 */
export function gbrainChildCommand(
  cmd: string,
  env: Record<string, string | undefined> = process.env,
  execPath: string = process.execPath,
  argv1: string | undefined = process.argv[1],
  platform: NodeJS.Platform = process.platform,
): string {
  const inv = resolveChildCliInvocation(env, execPath, argv1, () => null);
  if (!inv) return cmd;
  // execSync runs cmd.exe on Windows, which does not understand single quotes.
  const quote = platform === 'win32'
    ? (s: string) => `"${s}"`
    : (s: string) => `'${s.replace(/'/g, "'\\''")}'`;
  const prefix = [inv.cmd, ...inv.argsPrefix].map(quote).join(' ');
  return cmd.replace(/(^|\|\||&&|;)(\s*)gbrain(?=\s|$)/g, (_m, sep: string, space: string) => `${sep}${space}${prefix}`);
}

/**
 * Run a `gbrain ...` subcommand as a subprocess, capturing child stderr so a
 * failure surfaces the real reason. Used for the non-schema backfill phases
 * (extract/repair/stats) that aren't yet in-process. On Windows these may still
 * fail with `getaddrinfo ENOTFOUND`, but the operator now sees WHY instead of a
 * bare `Command failed`. Returns captured stdout (utf-8) on success.
 *
 * Note: stderr is piped (captured), so gbrain progress lines (which go to
 * stderr) are not shown live during these phases — acceptable for a one-shot
 * `apply-migrations` run; the failure reason matters more than live progress.
 */
/**
 * UDKB-266 (root 13537): durable archive + safe summary for one migration
 * subprocess. The RAW streams (full, as captured up to maxBuffer) append to
 * `<GBRAIN_HOME>/.gbrain/migrations/subprocess-<stamp>.log` — the existing
 * migrations state dir the ledger already writes; the archive notes when the
 * buffer truncated the capture. The summary handed to error objects carries
 * lengths, sha256s, exit status/signal and the archive path ONLY: raw child
 * text never enters a public shape (it can hold sensitive content); the
 * failure message embeds a bounded, explicitly-marked stderr tail for triage.
 */
function archiveSubprocessOutput(cmd: string, stdout: string, stderr: string,
                                 exit: { status: number | null; signal: string | null; error: string | null; timedOut?: boolean }): {
  failureMessage: string; archive: { path: string; stdout_bytes: number; stdout_sha256: string; stderr_bytes: number; stderr_sha256: string; truncated: boolean; status: number | null; signal: string | null; spawn_error: string | null; timed_out: boolean };
} {
  const { createHash } = require('node:crypto') as { createHash: (a: string) => { update: (d: string) => { digest: (b: string) => string } } };
  const sha = (t: string) => createHash('sha256').update(t).digest('hex');
  let path = '';
  try {
    const home = process.env.GBRAIN_HOME || require('node:os').homedir();
    const pathMod = require('node:path');
    const dir = pathMod.join(home, '.gbrain', 'migrations');
    require('node:fs').mkdirSync(dir, { recursive: true });
    path = pathMod.join(dir, `subprocess-${new Date().toISOString().replace(/[:.]/g, '-')}-${process.pid}.log`);
    const stamp = [
      '# migration subprocess archive',
      `# cmd: ${cmd}`,
      `# status: ${exit.status} signal: ${exit.signal ?? '-'} spawn_error: ${exit.error ?? '-'} timed_out: ${exit.timedOut === true}`,
      `# stdout ${Buffer.byteLength(stdout)} bytes; stderr ${Buffer.byteLength(stderr)} bytes (captured up to ${SUBPROCESS_MAX_BUFFER} per stream)`,
      '--- stdout ---', stdout, '--- stderr ---', stderr, '--- end ---', '',
    ].join('\n');
    require('node:fs').appendFileSync(path, stamp, { encoding: 'utf-8' });
  } catch { /* archive failure must never mask the child outcome; path stays '' */ }
  const archive = {
    path, stdout_bytes: Buffer.byteLength(stdout), stdout_sha256: sha(stdout),
    stderr_bytes: Buffer.byteLength(stderr), stderr_sha256: sha(stderr),
    truncated: Buffer.byteLength(stdout) >= SUBPROCESS_MAX_BUFFER || Buffer.byteLength(stderr) >= SUBPROCESS_MAX_BUFFER,
    status: exit.status, signal: exit.signal, spawn_error: exit.error, timed_out: exit.timedOut === true,
  };
  // UDKB-266 (root 13549/13554): redaction applies to the echoed COMMAND
  // string only. It masks URL-embedded credentials and is NOT content-safety
  // for anything else; no child stream text is published at all.
  const REDACT_URL = /(\w+):\/\/([^:\/@\s]+):([^@\s]+)@/g;
  const cause = exit.timedOut ? 'timed out'
    : exit.signal ? `killed by signal ${exit.signal}`
    : exit.status !== null ? `exit ${exit.status}` : 'spawn error';
  // UDKB-266 13554①: PUBLIC message = safe metadata only (cause, cmd echo
  // redacted, archive name, byte counts, sha prefixes). No raw child text.
  const failureMessage = `Command failed (${cause}): ${cmd.replace(REDACT_URL, '$1://[redacted]@')}`
    + (exit.error ? ` [${exit.error}]` : '')
    + (archive.path ? ` [archived: ${require('node:path').basename(archive.path)}]` : '')
    + ` [stdout ${archive.stdout_bytes}B sha ${archive.stdout_sha256.slice(0, 12)}; stderr ${archive.stderr_bytes}B sha ${archive.stderr_sha256.slice(0, 12)}]`;
  return { failureMessage, archive };
}

export function runGbrainSubprocess(cmd: string, opts?: { timeoutMs?: number }): string {
  try {
    // nosemgrep: javascript.lang.security.detect-child-process.detect-child-process -- cmd is a fixed migration subcommand string from the orchestrators; gbrainChildCommand prefixes the running CLI (#5184)
    // UDKB-266 (root 13533/13537): execSync could not surface child stderr on
    // SUCCESS (the run2 class of loss). spawnSync keeps the same timeout and
    // maxBuffer semantics but returns BOTH streams, the exit signal and the
    // spawn error, so nothing about how the child ended is lost.
    const res = spawnSync(gbrainChildCommand(cmd), {
      stdio: ['inherit', 'pipe', 'pipe'],
      timeout: opts?.timeoutMs ?? MIGRATE_ONLY_TIMEOUT_MS,
      env: process.env,
      maxBuffer: SUBPROCESS_MAX_BUFFER,
      encoding: 'utf-8',
      // shell:true keeps gbrainChildCommand's exact quoting/pipe semantics
      // (execSync also ran a shell); the command strings are fixed migration
      // subcommands from the orchestrators (#5184 nosemgrep basis unchanged).
      shell: true,
    });
    const out = res.stdout ?? '';
    const errOut = res.stderr ?? '';
    // Durable archive: the RAW captured streams (both, full, exactly as the
    // child produced them up to maxBuffer) go to the EXISTING migrations
    // state dir (~/.gbrain/migrations) — the same writable surface the
    // migration ledger already uses. Public phase details carry only the
    // SAFE summary: raw child text never enters a public result.
    const summary = archiveSubprocessOutput(cmd, out, errOut, {
      status: res.status ?? null,
      signal: res.signal ?? null,
      error: res.error ? String(res.error.message ?? res.error) : null,
      timedOut: res.error?.name === 'ETIMEDOUT' || undefined,
    });
    if (res.error || res.status !== 0) {
      // Full fidelity (root 13537): the thrown error carries stdout/stderr/
      // status/signal/spawn-error verbatim — an upper layer can distinguish
      // non-zero exit, timeout and signal death; the message keeps a bounded,
      // explicitly-marked stderr tail, never the raw full text.
      const e = new Error(summary.failureMessage) as Error & {
        stdout?: string; stderr?: string; status?: number | null; signal?: string | null;
        spawnError?: string; subprocessArchive?: unknown;
      };
      e.stdout = out;
      e.stderr = errOut;
      e.status = res.status ?? null;
      e.signal = res.signal ?? null;
      e.spawnError = res.error ? String(res.error.message ?? res.error) : undefined;
      e.subprocessArchive = summary.archive;
      throw e;
    }
    if (errOut) {
      // terminal forward (operator visibility) is IN ADDITION to the durable
      // archive above, never a substitute for it
      process.stderr.write(errOut.endsWith('\n') ? errOut : errOut + '\n');
    }
    return out;
  } catch (e: unknown) {
    // UDKB-266 (root 13537): errors thrown by the block above already carry
    // full fidelity (stdout/stderr/status/signal/spawn-error/archive) —
    // rethrow those VERBATIM. This wrapper only shapes errors that did not
    // come from our own throw (defensive: same fields, bounded tail).
    if (e && typeof e === 'object' && 'subprocessArchive' in (e as object)) throw e;
    const err = e as { message?: string; stderr?: Buffer | string; killed?: boolean; signal?: string };
    const stderrRaw = err?.stderr
      ? (Buffer.isBuffer(err.stderr) ? err.stderr.toString('utf-8') : String(err.stderr))
      : '';
    const lines = stderrRaw.split('\n').filter(Boolean);
    const base = err?.message ?? String(e);
    const kill = err?.killed ? ` [child killed, signal=${err?.signal ?? 'unknown'}]` : '';
    // UDKB-266 13554①: defensive path (our own throws carry the archive and
    // pass through above) — metadata only, never a raw excerpt.
    throw new Error(`${base}${kill} [defensive: stderr ${lines.length} lines; no excerpt — see the migration subprocess archive]`);
  }
}



/** Reject `p` if it doesn't settle within `ms`. The original promise keeps
 *  running (best-effort) but the caller sees a clear timeout error. */
async function withTimeout<T>(p: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new MigrateOnlyError(message)), ms);
  });
  try {
    return await Promise.race([p, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
