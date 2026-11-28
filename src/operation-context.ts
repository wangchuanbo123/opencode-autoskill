import { AsyncLocalStorage } from "node:async_hooks";
import { setTimeout as delay } from "node:timers/promises";

// Hooks traverse several stores during initialization. One async scope gives all
// of their lock waits the same deadline without changing long-lived SDK callers.
const operations = new AsyncLocalStorage<AbortSignal>();

export function operationSignal(): AbortSignal | undefined { return operations.getStore(); }
/** Some local host methods lack request options; cancellation still bounds our wait. */
export async function abortable<T>(signal: AbortSignal, operation: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([operation(), new Promise<never>((_, reject) => {
      onAbort = () => reject(signal.reason ?? new DOMException("Operation aborted", "AbortError"));
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) onAbort();
    })]);
  } finally { if (onAbort) signal.removeEventListener("abort", onAbort); }
}
export function checkOperation(): void { operationSignal()?.throwIfAborted(); }
export async function operationDelay(ms: number): Promise<void> {
  await delay(ms, undefined, { signal: operationSignal() });
}
export async function withOperationDeadline<T>(ms: number, work: () => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const parent = operationSignal();
  const signal = parent ? AbortSignal.any([parent, controller.signal]) : controller.signal;
  const timer = setTimeout(() => controller.abort(new Error("AutoSkill hook deadline exceeded.")), ms);
  try { return await operations.run(signal, work); } finally { clearTimeout(timer); }
}
