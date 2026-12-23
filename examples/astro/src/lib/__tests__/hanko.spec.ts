import type { AstroCookies } from "astro";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  SESSION_COOKIE,
  authenticate,
  hanko,
  publicOrigin,
  resumeOrCreateGrant,
  sameOrigin,
  sessionToken,
  subjectHandle
} from "../hanko.js";
import { localPath } from "../local-path.js";
import { createDeviceSession } from "../sessions.js";

/** The two methods the grant cookie goes through. */
const cookieJar = (initial: Record<string, string> = {}) => {
  const values = new Map(Object.entries(initial));
  const set = vi.fn<(name: string, value: string, options: object) => void>(
    (name, value) => {
      values.set(name, value);
    }
  );
  const get = (name: string) =>
    values.has(name) ? { value: values.get(name)! } : undefined;
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a stand-in for the part of Astro's class this uses
  return { cookies: { get, set } as unknown as AstroCookies, values, set };
};

const GRANT_COOKIE = `hanko_demo_grant`;

const open = async (cookies: AstroCookies, secure = true) =>
  resumeOrCreateGrant({
    cookies,
    clientId: `demo-tv`,
    verificationUri: `https://demo.example/link`,
    secure
  });

describe(`the grant cookie`, () => {
  it(`does not tell a stranger whether a code they guessed is live`, async () => {
    // WHY: anyone can write a cookie. The page used to look up the user code in it, with no sign-in and no limit, and answered by either keeping the code or replacing it.
    const live = await hanko.requestAuthorization({
      verificationUri: `https://demo.example/link`
    });
    for (const forged of [
      JSON.stringify({ device_code: `forged`, user_code: live.user_code }),
      live.user_code,
      live.user_code.replace(`-`, ``)
    ]) {
      const { cookies } = cookieJar({ [GRANT_COOKIE]: forged });
      const shown = await open(cookies);

      expect(shown.user_code).not.toBe(live.user_code);
      expect(shown.device_code).not.toBe(`forged`);
    }
  });

  it(`keeps the code on a reloaded screen for as long as it is waiting`, async () => {
    // WHY: replacing it would strand whoever is halfway through typing it, and keeping it after a decision would show a code that can never work.
    const { cookies, values } = cookieJar();
    const first = await open(cookies);
    expect([...values.values()]).toEqual([first.device_code]);

    await expect(open(cookies)).resolves.toEqual({
      ...first,
      expires_in: expect.any(Number)
    });
    await hanko.deny(first.user_code);
    expect((await open(cookies)).user_code).not.toBe(first.user_code);
  });

  it(`is only sent over TLS when the page is`, async () => {
    // WHY: it holds the device code, which collects the approval.
    for (const secure of [true, false]) {
      const { cookies, set } = cookieJar();
      await open(cookies, secure);
      expect(set).toHaveBeenCalledWith(
        GRANT_COOKIE,
        expect.any(String),
        expect.objectContaining({ httpOnly: true, secure })
      );
    }
  });
});

const withCookie = (cookie: string): Request =>
  new Request(`https://demo.example/`, { headers: { cookie } });

describe(`the session cookie`, () => {
  it(`reads a broken one as signed out instead of failing the page`, () => {
    // WHY: a cookie is whatever the client sends. "%zz" cannot be decoded, and every page that asks who is signed in answered 500.
    const request = withCookie(`${SESSION_COOKIE}=%zz`);
    expect(authenticate(request)).toBeNull();
    expect(sessionToken(request)).toBeUndefined();
  });

  it(`does not read another cookie whose name ends the same way`, () => {
    // WHY: a neighbouring app on the same host can set cookies. A match anywhere in the header let one of those stand in for ours.
    const { token } = createDeviceSession({
      subject: `did:plc:a`,
      handle: `alice.test`,
      clientId: `browser`,
      userAgent: null
    });
    expect(authenticate(withCookie(`x_${SESSION_COOKIE}=${token}`))).toBeNull();
    expect(authenticate(withCookie(`a=b; ${SESSION_COOKIE}=${token}`))).toBe(
      `did:plc:a`
    );
    // The identity is the DID, because handles change hands. The handle is only for showing.
    expect(subjectHandle(`did:plc:a`)).toBe(`alice.test`);
    expect(subjectHandle(`did:plc:unknown`)).toBe(`did:plc:unknown`);
  });
});

const from = (origin?: string, headers: Record<string, string> = {}) =>
  new Request(`http://internal.lan:4321/api/link`, {
    method: `POST`,
    headers: { ...headers, ...(origin === undefined ? {} : { origin }) }
  });

describe(`sameOrigin`, () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it(`compares with the configured origin, and never with one the request names`, () => {
    // WHY: this is what stops another site approving for a signed-in user. A header anyone can send must not be able to decide it.
    vi.stubEnv(`PUBLIC_ORIGIN`, `https://demo.example/`);
    const url = new URL(`http://internal.lan:4321/api/link`);
    const spoofed = { "x-forwarded-host": `evil.example` };

    expect(publicOrigin(url)).toBe(`https://demo.example`);
    expect(sameOrigin(from(`https://demo.example`), url)).toBe(true);
    expect(sameOrigin(from(`https://evil.example`, spoofed), url)).toBe(false);
    expect(sameOrigin(from(`http://internal.lan:4321`), url)).toBe(false);
    // What a sandboxed frame sends.
    expect(sameOrigin(from(`null`), url)).toBe(false);
  });

  it(`falls back to the address the request came in on`, () => {
    const url = new URL(`http://192.168.1.9:4321/api/link`);
    expect(sameOrigin(from(`http://192.168.1.9:4321`), url)).toBe(true);
    expect(sameOrigin(from(`https://evil.example`), url)).toBe(false);
    // Not a browser, so there is no user whose session could be borrowed.
    expect(sameOrigin(from(), url)).toBe(true);
  });
});

describe(`localPath`, () => {
  it(`only ever leads to a page on this site`, () => {
    // WHY: the link comes from the address bar. After a real sign-in on a real domain, people trust whatever page they land on.
    for (const next of [
      `https://evil.example`,
      `//evil.example`,
      `/\\evil.example`,
      `/\t/evil.example`,
      `/..//evil.example`,
      `/.//evil.example`,
      `data:text/html,x`,
      `evil`,
      ``,
      null
    ]) {
      expect(localPath(next), `next: ${next}`).toBe(`/link`);
    }
    expect(localPath(`/link?user_code=WDJB-MJHT#x`)).toBe(
      `/link?user_code=WDJB-MJHT#x`
    );
  });
});
