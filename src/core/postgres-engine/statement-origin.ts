/**
 * UDKB-266 (root 13539): WHICH CONSUMER a bounded statement belongs to.
 * The same AsyncLocalStorage shape as persistence/admission-origin.ts (#6696
 * A5): a trusted host-side caller wraps its section (`doctor:<check>`,
 * `status:<section>`, `sync-operator`, …) and every bounded statement inside
 * attributes its correlation metadata to that label. Never inferred, never
 * carries SQL text, parameters, result rows or secrets — a label string only,
 * constrained to a safe character set at the runBoundedStatement edge.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

const scope = new AsyncLocalStorage<{ label: string }>();

/** Runs `fn` with every bounded statement inside attributed to `label`. */
export function withStatementOrigin<T>(label: string, fn: () => Promise<T>): Promise<T> {
  return scope.run({ label }, fn);
}

/** The innermost statement-origin label, or undefined outside any scope. */
export function statementOrigin(): string | undefined {
  return scope.getStore()?.label;
}
