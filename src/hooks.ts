/**
 * Lifecycle observers, and the one rule about running them: a hook may fail, but it may not change what happened.
 *
 * The server calls these only after the store has accepted the write, so an observer never hears about an approval that was not kept. By then the outcome is settled, which is why a hook that throws is reported rather than passed on: failing the request would tell the phone its approval did not work, or lose a redeemed approval that cannot be asked for twice.
 */

import type { GrantEvent, GrantState } from "./machine.js";
import { runHook } from "./run-hook.js";
import type { DeviceGrant } from "./types.js";

/**
 * Observers of a grant's lifecycle. All optional, all fire after the store has the new state.
 *
 * They run on the server and receive the whole record, `device_code` included. Take care not to log it. They are not awaited: work that has to finish before the response belongs in your own code around the call.
 */
export interface GrantHooks {
  /** Any successful transition. */
  onTransition?: (from: GrantState, to: GrantState, grant: DeviceGrant) => void;
  /** The user authorized. `subject` is whoever they are to the host app. */
  onApproved?: (subject: string, grant: DeviceGrant) => void;
  /** The user refused. */
  onDenied?: (grant: DeviceGrant) => void;
  /** The deadline passed without a decision, or before redemption. */
  onExpired?: (grant: DeviceGrant) => void;
  /** The device redeemed its approval. Terminal. */
  onRedeemed?: (subject: string, grant: DeviceGrant) => void;
  /**
   * The approved `data` no longer passed `parseApproval` when the device came for it. Terminal.
   *
   * The device is told its code expired, so this is the only place the real reason shows up.
   */
  onInvalid?: (error: unknown, grant: DeviceGrant) => void;
  /**
   * A decision the current state does not accept.
   *
   * Not an error — a user tapping twice legitimately produces one — but worth surfacing, since a burst of them means a confused caller.
   */
  onRejected?: (state: GrantState, event: GrantEvent[`type`]) => void;
  /** Another hook threw or rejected. Defaults to `console.error`. If this fails too, that error is dropped. */
  onHookError?: (error: unknown) => void;
}

const run = (hooks: GrantHooks, call: () => unknown): void => {
  void runHook(call, hooks.onHookError);
};

/** Announce a transition the store has accepted. */
export const announce = (
  hooks: GrantHooks,
  from: GrantState,
  event: GrantEvent,
  grant: DeviceGrant
): void => {
  run(hooks, () => hooks.onTransition?.(from, grant.status, grant));

  switch (event.type) {
    case `APPROVE`: {
      run(hooks, () => hooks.onApproved?.(event.subject, grant));
      break;
    }
    case `DENY`: {
      run(hooks, () => hooks.onDenied?.(grant));
      break;
    }
    case `EXPIRE`: {
      run(hooks, () => hooks.onExpired?.(grant));
      break;
    }
    case `REDEEM`: {
      run(hooks, () => hooks.onRedeemed?.(grant.subject ?? ``, grant));
      break;
    }
    case `INVALIDATE`: {
      run(hooks, () => hooks.onInvalid?.(event.error, grant));
      break;
    }
    // no default
  }
};

/** Announce a decision that was refused. */
export const announceRejected = (
  hooks: GrantHooks,
  state: GrantState,
  event: GrantEvent
): void => {
  run(hooks, () => hooks.onRejected?.(state, event.type));
};
