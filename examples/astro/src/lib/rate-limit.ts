/**
 * Attempt limiting for the approval endpoint.
 *
 * A user code is short enough to guess, so RFC 8628 §5.1 pairs it with a limit on attempts. hanko makes you choose one and leaves the counting to you.
 *
 * Counted per approver. They are signed in, so a guesser spends their own allowance: there is no header to change for a fresh one, and a venue whose phones all share one address does not lock itself out. An attacker with many accounts still gets one allowance each, which is what your sign-up limits are for.
 *
 * In-memory, so it is per-instance and resets on restart. Correct for a demo
 * on one Node process and WRONG for more, where an attacker spreads attempts
 * across instances — use Redis, a Durable Object, or your platform's limiter
 * there.
 */

import type { RateLimiter } from "@saeris/hanko/handlers";

interface Attempt {
  count: number;
  /** Epoch ms when this window opened. */
  since: number;
}

export interface RateLimitOptions {
  /** Requests allowed per window. Approving one device takes two: looking the code up, and deciding. */
  max?: number;
  /** Window length in ms. */
  windowMs?: number;
  now?: () => number;
}

export const createRateLimiter = ({
  max = 10,
  windowMs = 60_000,
  now = (): number => Date.now()
}: RateLimitOptions = {}): RateLimiter => {
  const attempts = new Map<string, Attempt>();

  return ({ subject }) => {
    const at = now();

    // Swept opportunistically rather than on a timer: a serverless instance
    // may be frozen between requests, so a timer cannot be relied on to run.
    for (const [existing, attempt] of attempts) {
      if (at - attempt.since > windowMs) attempts.delete(existing);
    }

    const current = attempts.get(subject);
    if (current === undefined) {
      attempts.set(subject, { count: 1, since: at });
      return true;
    }

    current.count += 1;
    // Deliberately does NOT extend the window on a rejected attempt. Someone
    // who mistyped a few times gets a minute's wait, not one that restarts
    // whenever they try again.
    return current.count <= max;
  };
};
