/**
 * Code generation.
 *
 * Two codes with opposite constraints:
 *
 * - `user_code` is read off a TV across a room and typed on a phone, so it must
 *   be SHORT. That caps its entropy, which is why RFC 8628 §5.1 requires the
 *   server to rate-limit attempts — the code alone is not brute-force safe.
 * - `device_code` is never displayed, so it has no usability ceiling. The spec
 *   says "a very high entropy code SHOULD be used".
 *
 * @see https://datatracker.ietf.org/doc/html/rfc8628#section-5.1
 */

/**
 * RFC 8628 §6.1's recommended base-20 alphabet: consonants only.
 *
 * No vowels, so generated codes cannot accidentally spell words. No digits, so
 * there is no 0/O or 1/l/I confusion. 20^8 ≈ 34.5 bits at 8 characters, which
 * the spec pairs with a 5-attempt rate limit.
 */
export const BASE20_ALPHABET = `BCDFGHJKLMNPQRSTVWXZ`;

/**
 * Digits only — better for non-Latin locales and numeric TV remotes, which is
 * why Plex-style flows often use them. Lower entropy per character than base-20
 * (10 vs 20), so prefer a longer code when using this.
 */
export const NUMERIC_ALPHABET = `0123456789`;

/** Bytes of entropy for `device_code`. 32 bytes = 256 bits. */
const DEVICE_CODE_BYTES = 32;

/**
 * Rejection-sampled index below `size`, which can be at most 256.
 *
 * A naive `byte % size` is biased whenever 256 is not a multiple of
 * the alphabet size (it is not, for 20): low indices would come up more often.
 * We discard bytes above the largest clean multiple instead. This matters — a
 * skewed distribution shrinks the effective keyspace an attacker must search.
 */
export const randomIndex = (size: number): number => {
  const limit = Math.floor(256 / size) * size;
  // One byte cannot reach further, and no byte would ever be accepted.
  if (limit === 0) throw new RangeError(`cannot draw from ${size} choices`);
  const buf = new Uint8Array(1);
  let byte: number;
  do {
    crypto.getRandomValues(buf);
    byte = buf[0]!;
  } while (byte >= limit);
  return byte % size;
};

export interface UserCodeOptions {
  /** Significant characters, excluding any separator. Spec example uses 8. */
  length?: number;
  /** Character set to draw from. Defaults to {@link BASE20_ALPHABET}. Only A-Z and 0-9, each at most once, because typed codes are reduced to those before they are compared. */
  alphabet?: string;
  /**
   * Inserted every `groupSize` characters purely for legibility.
   * The stored/compared form never contains it — see {@link normalizeUserCode}.
   */
  separator?: string;
  /** Characters per visual group. Ignored when `separator` is empty. */
  groupSize?: number;
}

/**
 * Refuse options whose codes would be guessable or could not be matched.
 *
 * The server runs this when it is constructed, so a bad alphabet fails at startup rather than on a screen.
 */
export const checkUserCodeOptions = ({
  length = 8,
  alphabet = BASE20_ALPHABET
}: UserCodeOptions = {}): void => {
  if (!Number.isInteger(length) || length < 1) {
    throw new RangeError(`user code length must be a whole number >= 1`);
  }
  if (alphabet.length < 2) {
    throw new RangeError(`alphabet needs >= 2 characters`);
  }
  // Anything normalization drops or changes is a character no typed code can contain. A code made only of those would be stored as the empty string.
  // oxlint-disable-next-line no-use-before-define -- declared next to the rule it implements, further down
  if (normalizeUserCode(alphabet) !== alphabet) {
    throw new RangeError(`alphabet may only contain A-Z and 0-9`);
  }
  if (new Set(alphabet).size !== alphabet.length) {
    throw new RangeError(`alphabet repeats a character`);
  }
};

/**
 * Generate a user-facing code, formatted for display.
 *
 * Defaults follow the spec's worked example: 8 base-20 characters shown as
 * `WDJB-MJHT`.
 */
export const generateUserCode = (options: UserCodeOptions = {}): string => {
  checkUserCodeOptions(options);
  const {
    length = 8,
    alphabet = BASE20_ALPHABET,
    separator = `-`,
    groupSize = 4
  } = options;

  let code = ``;
  for (let i = 0; i < length; i++) {
    code += alphabet[randomIndex(alphabet.length)];
  }

  if (!separator || groupSize < 1) return code;

  const groups: string[] = [];
  for (let i = 0; i < code.length; i += groupSize) {
    groups.push(code.slice(i, i + groupSize));
  }
  return groups.join(separator);
};

/**
 * Canonicalize user input before comparison.
 *
 * RFC 8628 §6.1: the server strips punctuation it added for readability, and
 * uppercases A-Z codes. Without this, a user typing `wdjb mjht` — which is what
 * a phone keyboard will autocorrect toward — fails against `WDJB-MJHT` for no
 * reason the user can see.
 *
 * Strips ALL non-alphanumerics, so it is agnostic to whichever separator the
 * display format used.
 */
export const normalizeUserCode = (input: string): string =>
  input.replaceAll(/[^a-zA-Z0-9]/gu, ``).toUpperCase();

/**
 * Generate a `device_code`: 256 bits, base64url, no padding.
 *
 * base64url (not base64) because this value travels in URLs and form bodies,
 * where `+` and `/` would need escaping.
 */
export const generateDeviceCode = (): string => {
  const bytes = new Uint8Array(DEVICE_CODE_BYTES);
  crypto.getRandomValues(bytes);
  let binary = ``;
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replaceAll("+", `-`)
    .replaceAll("/", `_`)
    .replace(/[=]+$/u, ``);
};
