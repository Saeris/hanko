/**
 * Running code the host gave us to observe with, which may fail but may not change what happened.
 *
 * Shared by the server and both clients, which all have the same reason for it: by the time a hook runs the outcome is settled, and an approval that has been handed over cannot be asked for again.
 */

/** Told about a hook that threw or rejected. Returns `unknown` rather than nothing because it may be async, and may itself fail. */
export type HookErrorReporter = (error: unknown) => unknown;

const logHookError: HookErrorReporter = (error) => {
  // oxlint-disable-next-line no-console -- the caller supplied no other place for it, and dropping the error would hide a broken hook
  console.error(`[hanko] a lifecycle hook failed`, error);
};

/**
 * Run one hook without letting it fail the operation around it. Never rejects, so callers do not wait for it.
 *
 * Both calls are awaited because an async function is assignable to one that returns void, and its rejection would otherwise be unhandled, which ends a Node process. A synchronous hook has already run by the time this returns.
 */
export const runHook = async (
  call: () => unknown,
  onHookError: HookErrorReporter = logHookError
): Promise<void> => {
  try {
    await call();
  } catch (error) {
    try {
      await onHookError(error);
    } catch {
      // Nowhere left to report to.
    }
  }
};
