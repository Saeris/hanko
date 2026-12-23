import type { DeviceGrant } from "../types.js";

/** The later of two times, either of which may be missing. */
const latest = (a?: number, b?: number): number | undefined =>
  a === undefined || b === undefined ? (a ?? b) : Math.max(a, b);

/**
 * `next`, with the pacing it would undo taken from `stored`.
 *
 * Polls that overlap each write back the interval they read. Applied inside the store's atomic step, this makes the order they land in irrelevant.
 */
export const keepPacing = (
  stored: DeviceGrant,
  next: DeviceGrant
): DeviceGrant => ({
  ...next,
  interval: Math.max(stored.interval, next.interval),
  lastPolledAt: latest(stored.lastPolledAt, next.lastPolledAt)
});
