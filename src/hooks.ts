/**
 * Hook invocation helper.
 *
 * Lifecycle hooks are observer callbacks supplied by the caller. A throwing or
 * misbehaving hook must never corrupt a run, so every invocation is guarded.
 */

/**
 * Invoke an optional hook with the given argument, swallowing any error it
 * throws. Returns nothing; hooks are fire-and-forget observers.
 */
export function callHook<T>(
  hook: ((arg: T) => void) | undefined,
  arg: T,
): void {
  if (!hook) return;
  try {
    hook(arg);
  } catch {
    // Intentionally ignored: observer errors must not affect task outcomes.
  }
}
