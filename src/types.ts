/**
 * Wire types for the OAuth 2.0 Device Authorization Grant (RFC 8628).
 *
 * Field names are the spec's, not ours — they cross the network to clients we
 * do not control, so they are forever-identifiers. Do not rename them to fit
 * local style.
 *
 * @see https://datatracker.ietf.org/doc/html/rfc8628
 */

import type { GrantState } from "./machine.js";

/** RFC 8628 §3.2 — device authorization response. */
export interface DeviceAuthorizationResponse {
  /** High-entropy secret the device polls with. Never shown to the user. */
  device_code: string;
  /** Short code the user reads off the screen and types (or verifies). */
  user_code: string;
  /** Where the user goes to authorize. */
  verification_uri: string;
  /**
   * `verification_uri` with the `user_code` embedded, for QR/NFC.
   * OPTIONAL in the spec; we always emit it because the QR path is the point.
   */
  verification_uri_complete?: string;
  /** Lifetime in seconds of BOTH codes. */
  expires_in: number;
  /** Minimum seconds between polls. Spec default is 5. */
  interval: number;
}

/** RFC 8628 §3.5 — token endpoint error codes for this grant. */
export type DeviceAuthorizationError =
  /** Keep polling; the user has not finished yet. */
  | `authorization_pending`
  /** Keep polling, but permanently add 5s to the interval. */
  | `slow_down`
  /** Stop. The user said no. */
  | `access_denied`
  /** Stop. The codes aged out. */
  | `expired_token`;

/** The grant type URN. Sent verbatim as `grant_type`. */
export const DEVICE_CODE_GRANT_TYPE =
  `urn:ietf:params:oauth:grant-type:device_code` as const;

/**
 * Lifecycle of one authorization attempt.
 *
 * Aliased from `machine.ts`, which owns the states and the legal transitions
 * between them. Kept under its record-field name so a store adapter can type
 * its status column without importing the machine.
 */
export type GrantStatus = GrantState;

/**
 * A stored authorization attempt.
 *
 * `subject` is whatever the host app uses to identify the approving user (a
 * DID, a user id, a session id), and `data` is whatever they approved. hanko never interprets either — it only carries them
 * from the approving device back to the polling device.
 *
 * This is a store payload. It holds `device_code`, which redeems the grant, so do not send it to a browser; `lookup` returns the part an approval page may show.
 */
export interface DeviceGrant {
  device_code: string;
  /** Normalized: what a typed code is compared against. */
  user_code: string;
  /** The same code as the device shows it. Kept rather than rebuilt, so a change to the display format cannot make the two screens disagree about a code already in use. */
  display_code: string;
  status: GrantStatus;
  /** Epoch ms. Compared against an injected clock, never `Date.now()` directly. */
  expiresAt: number;
  /** Seconds. Mutable: `slow_down` raises it. */
  interval: number;
  /** OAuth client that started the flow, if the host app tracks clients. */
  clientId?: string;
  /** Requested scopes, uninterpreted. */
  scope?: string;
  /** Who approved. Set when status becomes `approved`. */
  subject?: string;
  /** What they approved, as JSON values only: `approve` reduces it to those before it gets here. A column that reads back as `null` is the same as none. */
  data?: unknown;
  /** Epoch ms of the last poll, for `slow_down` enforcement. */
  lastPolledAt?: number;
}

/** Who a client is, in terms its user would recognise. */
export interface ClientDescription {
  name: string;
  /** Page about the client. Link it only if it is `https:`. */
  uri?: string;
  logoUri?: string;
}

/**
 * Persistence boundary.
 *
 * Deliberately tiny so adapters (Redis, Supabase, Better-Auth, Durable Objects)
 * are short. All methods may be async. Lookup by BOTH codes is required: the
 * device polls by `device_code`, the user approves by `user_code`.
 *
 * Both writes are conditional, and the condition has to be checked in the same atomic step as the write. A phone approves while the device polls, so reading, comparing and then writing would let one overwrite the other: an approval erased by a poll, or one approval redeemed twice. In SQL this is a unique index and a `WHERE` clause:
 *
 * ```sql
 * INSERT INTO grants (...) VALUES (...) ON CONFLICT DO NOTHING;
 * UPDATE grants SET ..., interval = GREATEST(interval, $3), last_polled_at = GREATEST(last_polled_at, $4)
 *   WHERE device_code = $1 AND status = $2;
 * ```
 *
 * with the affected row count as the answer. A store that cannot do this, such as Workers KV, cannot back a grant.
 */
export interface DeviceGrantStore {
  /** Add a grant. `false` when either of its codes is already in use, leaving the existing grant as it was. */
  create(grant: DeviceGrant): Promise<boolean> | boolean;
  findByDeviceCode(
    deviceCode: string
  ): Promise<DeviceGrant | null> | DeviceGrant | null;
  findByUserCode(
    userCode: string
  ): Promise<DeviceGrant | null> | DeviceGrant | null;
  /**
   * Replace a grant if its stored status is still `expected`. `false` when the status has changed or the grant is gone.
   *
   * `interval` and `lastPolledAt` must only ever go up: keep the stored value when it is higher. Polls that overlap each write what they read, and the slower one would otherwise undo a `slow_down`. In SQL, `interval = GREATEST(interval, $3)`. A store that skips this still protects every decision, and only loses pacing.
   */
  update(grant: DeviceGrant, expected: GrantStatus): Promise<boolean> | boolean;
  /** Drop expired grants. Called before each `create`, so their codes are free again; may be a no-op with TTL stores. */
  prune?(now: number): Promise<void> | void;
}
