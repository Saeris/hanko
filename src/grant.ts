/**
 * A single authorization attempt, as an object that owns its own state.
 *
 * The state machine in `machine.ts` is pure; this class is the boundary around
 * it. `#private` fields are a genuine runtime boundary, not a compile-time
 * convention — which matters here because what is being protected is a bearer
 * credential (`device_code`) and, after approval, the identity that redeeming
 * it hands over. Nothing outside this class can reach either by accident.
 *
 * Moving a grant only changes this object. Persisting the move, and telling anyone about it, is the server's job, in that order.
 */

import {
  grantTransition,
  isGrantSettled,
  type GrantEvent,
  type GrantState
} from "./machine.js";
import type { DeviceGrant } from "./types.js";

export class Grant {
  readonly #deviceCode: string;
  readonly #userCode: string;
  readonly #displayCode: string;
  readonly #expiresAt: number;
  readonly #clientId: string | undefined;
  readonly #scope: string | undefined;

  #state: GrantState;
  #subject: string | undefined;
  #data: unknown;
  #interval: number;
  #lastPolledAt: number | undefined;

  constructor(grant: DeviceGrant) {
    this.#deviceCode = grant.device_code;
    this.#userCode = grant.user_code;
    this.#displayCode = grant.display_code;
    this.#expiresAt = grant.expiresAt;
    // A SQL store reads an unset column back as `null`, which must not pass for a client id.
    this.#clientId = grant.clientId ?? undefined;
    this.#scope = grant.scope ?? undefined;
    this.#state = grant.status;
    this.#subject = grant.subject ?? undefined;
    this.#data = grant.data ?? undefined;
    this.#interval = grant.interval;
    this.#lastPolledAt = grant.lastPolledAt ?? undefined;
  }

  /** Rehydrate from a store record. */
  static from(grant: DeviceGrant): Grant {
    return new Grant(grant);
  }

  get state(): GrantState {
    return this.#state;
  }

  get userCode(): string {
    return this.#userCode;
  }

  /** The code as the device shows it. */
  get displayCode(): string {
    return this.#displayCode;
  }

  get clientId(): string | undefined {
    return this.#clientId;
  }

  get scope(): string | undefined {
    return this.#scope;
  }

  get expiresAt(): number {
    return this.#expiresAt;
  }

  get interval(): number {
    return this.#interval;
  }

  get settled(): boolean {
    return isGrantSettled(this.#state);
  }

  /**
   * The approving identity — readable only once approved.
   *
   * Deliberately not a plain field: reading it in any other state is a caller
   * bug, and returning `undefined` silently would let it be handed to a session
   * factory as an empty subject. A stored approval without one is refused for the same reason: `approve` never writes that, so something else did.
   */
  get subject(): string {
    if (this.#state !== `approved` && this.#state !== `consumed`) {
      throw new Error(
        `subject is not available while the grant is ${this.#state}`
      );
    }
    if (!this.#subject) {
      throw new Error(`the stored grant is ${this.#state} but has no subject`);
    }
    return this.#subject;
  }

  /** What was approved, unvalidated: the server runs `parseApproval` on it before it goes anywhere. Readable when {@link subject} is. */
  get data(): unknown {
    if (this.#state !== `approved` && this.#state !== `consumed`) {
      throw new Error(
        `data is not available while the grant is ${this.#state}`
      );
    }
    return this.#data;
  }

  /** Whether this grant's deadline has passed as of `now`. */
  expired(now: number): boolean {
    return now >= this.#expiresAt;
  }

  /**
   * Whether a poll at `now` arrives sooner than the agreed interval.
   *
   * The first poll is always allowed; only a second one inside the window is
   * early. Used by the server to decide between `authorization_pending` and
   * `slow_down`.
   */
  pollingTooSoon(now: number): boolean {
    return (
      this.#lastPolledAt !== undefined &&
      now - this.#lastPolledAt < this.#interval * 1000
    );
  }

  /** Record that a poll happened, without changing state. */
  markPolled(now: number): void {
    this.#lastPolledAt = now;
  }

  /**
   * Apply `slow_down`: add 5s permanently, per RFC 8628 §3.5.
   *
   * A method rather than a setter — the increment is the spec's, not the
   * caller's, and exposing the interval for assignment would invite an
   * exponential backoff that the spec reserves for connection failures.
   */
  slowDown(now: number): number {
    this.#interval += 5;
    this.#lastPolledAt = now;
    return this.#interval;
  }

  /**
   * Send an event. Returns whether it moved the grant.
   *
   * The only way to change state. Illegal events are rejected rather than
   * throwing: double-approval and re-redemption are things a real caller does,
   * and they must be no-ops rather than crashes.
   */
  send(event: GrantEvent): boolean {
    const from = this.#state;
    const to = grantTransition(from, event);

    if (to === from) return false;

    if (event.type === `APPROVE`) {
      this.#subject = event.subject;
      this.#data = event.data;
    }
    this.#state = to;
    return true;
  }

  /**
   * Plain record for persistence.
   *
   * Named `toJSON` so `JSON.stringify` picks it up — but note it includes
   * `device_code`, `subject` and `data`, so it is a store payload, not something to
   * send to a client.
   */
  toJSON(): DeviceGrant {
    return {
      device_code: this.#deviceCode,
      user_code: this.#userCode,
      display_code: this.#displayCode,
      status: this.#state,
      expiresAt: this.#expiresAt,
      interval: this.#interval,
      clientId: this.#clientId,
      scope: this.#scope,
      subject: this.#subject,
      data: this.#data,
      lastPolledAt: this.#lastPolledAt
    };
  }
}
