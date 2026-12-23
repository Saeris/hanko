/** Never resolved, only used to parse against. */
const BASE = `https://here.invalid`;

/**
 * A path on this site, from a `next` parameter that anyone can write.
 *
 * Judged after parsing, because that is what the browser will act on: `/\evil.example` and `/..//evil.example` both start with a single slash and both leave.
 */
export const localPath = (next: string | null, fallback = `/link`): string => {
  if (!next?.startsWith(`/`) || !URL.canParse(next, BASE)) return fallback;

  const { origin, pathname, search, hash } = new URL(next, BASE);
  return origin === BASE && !pathname.startsWith(`//`)
    ? `${pathname}${search}${hash}`
    : fallback;
};
