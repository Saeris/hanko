import { describe, expect, it, vi } from "vite-plus/test";
import {
  createApprovalHandler,
  createAuthorizationHandler,
  createHandlers,
  forwardedOrigin
} from "../handlers.js";
import type { HandlerOptions, RateLimiter } from "../handlers.js";
import { HankoServer } from "../server.js";
import type { Approval } from "../server.js";
import { DEVICE_CODE_GRANT_TYPE } from "../types.js";
import { KvDeviceGrantStore } from "../stores/kv.js";
import { fakeKv, setupServer } from "./support.js";

const setup = ({
  subject = `did:plc:example`,
  now,
  parseApproval,
  ...options
}: {
  subject?: string | null;
  now?: () => number;
  parseApproval?: (value: unknown) => unknown;
} & Partial<Omit<HandlerOptions, `server` | `authenticate`>> = {}) => {
  const kv = fakeKv();
  const server = new HankoServer({
    store: new KvDeviceGrantStore({ kv }),
    verificationUri: `https://example.com/link`,
    now,
    parseApproval
  });
  const createSession = vi.fn<(approval: Approval) => unknown>((approval) => ({
    access_token: `tok-${approval.subject}`
  }));
  const handlers = createHandlers({
    server,
    authenticate: () => subject,
    createSession,
    rateLimit: false,
    ...options
  });
  return { handlers, kv, createSession };
};

const post = (url: string, body: Record<string, string>): Request =>
  new Request(url, {
    method: `POST`,
    headers: { "content-type": `application/x-www-form-urlencoded` },
    body: new URLSearchParams(body)
  });

/** A well-formed device poll: what a compliant client sends. */
const poll = (
  deviceCode: string,
  extra: Record<string, string> = {}
): Request =>
  post(`https://api.test/device/token`, {
    grant_type: DEVICE_CODE_GRANT_TYPE,
    device_code: deviceCode,
    ...extra
  });

/** A POST whose body and content type are sent exactly as given. */
const raw = (url: string, contentType: string, body: string): Request =>
  new Request(url, {
    method: `POST`,
    headers: { "content-type": contentType },
    body
  });

const startFlow = async (
  handlers: ReturnType<typeof createHandlers>,
  params: Record<string, string> = {}
): Promise<{ device_code: string; user_code: string }> => {
  const response = await handlers.authorize(
    post(`https://api.test/device/authorize`, params)
  );
  return (await response.json()) as {
    device_code: string;
    user_code: string;
  };
};

/** Decide a code the way the approval page does. */
const decide = async (
  handlers: ReturnType<typeof createHandlers>,
  userCode: string,
  fields?: Record<string, string>
): Promise<Response> =>
  handlers.approval(
    post(`https://api.test/link`, {
      user_code: userCode,
      ...(fields ?? { approved: `true` })
    })
  );

/** Everything a caller can observe about a response. */
const observed = async (
  response: Response
): Promise<{
  status: number;
  headers: Record<string, string>;
  body: string;
}> => ({
  status: response.status,
  headers: Object.fromEntries(response.headers),
  body: await response.text()
});

describe(`edge handlers`, () => {
  it(`carries a whole flow across separate requests`, async () => {
    // WHY: the point of the edge story. Nothing is held in the instance
    // between calls, so each request rehydrates from the store — which is what
    // lets these run on a worker that may be frozen or replaced mid-flow.
    const { handlers, createSession } = setup();

    const authorized = await handlers.authorize(
      post(`https://api.test/device/authorize`, { client_id: `taproom-tv` })
    );
    const grant = (await authorized.json()) as {
      device_code: string;
      user_code: string;
    };

    const client = { client_id: `taproom-tv` };
    const pending = await handlers.token(poll(grant.device_code, client));
    expect(pending.status).toBe(400);
    await expect(pending.json()).resolves.toEqual({
      error: `authorization_pending`
    });

    const approved = await handlers.approval(
      post(`https://api.test/link`, {
        user_code: grant.user_code,
        approved: `true`
      })
    );
    expect(approved.status).toBe(200);

    const redeemed = await handlers.token(poll(grant.device_code, client));
    await expect(redeemed.json()).resolves.toEqual({
      access_token: `tok-did:plc:example`
    });
    expect(createSession).toHaveBeenCalledWith({
      subject: `did:plc:example`,
      data: undefined,
      clientId: `taproom-tv`,
      scope: undefined
    });
  });

  it(`returns RFC status codes, not 200s`, async () => {
    // WHY: a compliant client reads `error` from a 400 body. Answering 200 for
    // `authorization_pending` would make hanko's server incompatible with any
    // client it did not ship itself.
    const { handlers } = setup();
    const response = await handlers.token(poll(`nope`));
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: `expired_token` });
  });

  it(`returns what the approval screen must show, and nothing more`, async () => {
    // WHY: RFC 8628 §3.3.1 asks the server to display the user code so the
    // person can check it matches the device — "The server SHOULD display the
    // user_code to the user and ask them to verify that it matches the
    // user_code being displayed on the device". Withholding it would leave
    // them approving an unlabelled request with nothing to compare.
    //
    // `device_code` is different: it IS the bearer credential. Returning it
    // would let anyone able to resolve a user code redeem the grant instead of
    // the device that started the flow.
    const { handlers } = setup();
    const authorized = await handlers.authorize(
      post(`https://api.test/device/authorize`, { client_id: `demo-tv` })
    );
    const grant = (await authorized.json()) as { user_code: string };

    const lookup = await handlers.approval(
      new Request(
        `https://api.test/link?user_code=${encodeURIComponent(grant.user_code)}`
      )
    );
    const body = (await lookup.json()) as Record<string, unknown>;

    // As the device shows it, dash included: this is one half of a comparison by eye.
    expect(body).toEqual({
      user_code: grant.user_code,
      client_id: `demo-tv`,
      expires_in: expect.any(Number)
    });
  });

  it(`refuses approval from an unauthenticated caller`, async () => {
    // WHY: the trust boundary. The approving device's session is what the TV
    // inherits — an anonymous caller must not be able to grant anything.
    const { handlers } = setup({ subject: null });
    const response = await handlers.approval(
      post(`https://api.test/link`, {
        user_code: `WDJB-MJHT`,
        approved: `true`
      })
    );
    expect(response.status).toBe(401);
  });

  it(`refuses an approver whose session names nobody`, async () => {
    // WHY: "not signed in" comes back as undefined from an optional chain, or as "" from a blank column. Only `null` used to count, so the rest approved, and signed the device in as an account called "".
    const server = new HankoServer({
      store: new KvDeviceGrantStore({ kv: fakeKv() }),
      verificationUri: `https://example.com/link`
    });
    const rateLimit = vi.fn<RateLimiter>(() => true);
    for (const subject of [undefined, ``, 0, false, 7, {}]) {
      const { user_code: userCode } = await server.requestAuthorization();
      const approval = createApprovalHandler({
        server,
        // @ts-expect-error -- what a JavaScript caller can return
        authenticate: () => subject,
        rateLimit
      });
      const response = await approval(
        post(`https://api.test/link`, { user_code: userCode, approved: `true` })
      );

      expect(response.status).toBe(401);
      await expect(server.lookup(userCode)).resolves.not.toBeNull();
    }
    expect(rateLimit).not.toHaveBeenCalled();
  });

  it(`denies when the approval flag is absent`, async () => {
    // WHY: fail closed. A malformed or truncated body must never be read as
    // consent.
    const { handlers } = setup();
    const authorized = await handlers.authorize(
      post(`https://api.test/device/authorize`, {})
    );
    const grant = (await authorized.json()) as {
      device_code: string;
      user_code: string;
    };

    await handlers.approval(
      post(`https://api.test/link`, { user_code: grant.user_code })
    );

    const polled = await handlers.token(poll(grant.device_code));
    await expect(polled.json()).resolves.toEqual({ error: `access_denied` });
  });

  it(`marks responses no-store`, async () => {
    // WHY: a cached `authorization_pending` served to a later poll would stall
    // the device until its code expired, with no error to explain why.
    const { handlers } = setup();
    const response = await handlers.authorize(
      post(`https://api.test/device/authorize`, {})
    );
    expect(response.headers.get(`cache-control`)).toBe(`no-store`);
  });

  it(`accepts JSON as well as form encoding`, async () => {
    // WHY: the spec says form-encoded, but hosts post JSON from their own front
    // end constantly. Rejecting it would be pedantry, not security.
    const { handlers } = setup();
    const response = await handlers.authorize(
      new Request(`https://api.test/device/authorize`, {
        method: `POST`,
        headers: { "content-type": `application/json` },
        body: JSON.stringify({ client_id: `taproom-tv` })
      })
    );
    expect(response.status).toBe(200);
  });

  it(`requires grant_type, so a request is only ever read as the grant it names`, async () => {
    // WHY: RFC 8628 §3.4 makes `grant_type` REQUIRED. A token endpoint that
    // ignores it redeems device codes for requests that never asked to.
    const { handlers, createSession } = setup();
    const grant = await startFlow(handlers);
    await handlers.approval(
      post(`https://api.test/link`, {
        user_code: grant.user_code,
        approved: `true`
      })
    );

    const attempts: Record<string, string>[] = [
      { device_code: grant.device_code },
      // RFC 6749 §3.2: a parameter sent without a value counts as omitted.
      { grant_type: ``, device_code: grant.device_code }
    ];
    for (const body of attempts) {
      const response = await handlers.token(
        post(`https://api.test/device/token`, body)
      );
      expect(response.status).toBe(400);
      expect(response.headers.get(`cache-control`)).toBe(`no-store`);
      await expect(response.json()).resolves.toEqual({
        error: `invalid_request`
      });
    }
    expect(createSession).not.toHaveBeenCalled();
  });

  it(`refuses another grant type without spending the approval the device is waiting for`, async () => {
    // WHY: redeeming is one-shot. A wrong request that consumed the grant would
    // sign nobody in and leave the real device with `expired_token`.
    const { handlers, createSession } = setup();
    const grant = await startFlow(handlers);
    await handlers.approval(
      post(`https://api.test/link`, {
        user_code: grant.user_code,
        approved: `true`
      })
    );

    const wrong = await handlers.token(
      post(`https://api.test/device/token`, {
        grant_type: `authorization_code`,
        device_code: grant.device_code
      })
    );
    expect(wrong.status).toBe(400);
    expect(wrong.headers.get(`cache-control`)).toBe(`no-store`);
    await expect(wrong.json()).resolves.toEqual({
      error: `unsupported_grant_type`
    });
    expect(createSession).not.toHaveBeenCalled();

    const correct = await handlers.token(poll(grant.device_code));
    await expect(correct.json()).resolves.toEqual({
      access_token: `tok-did:plc:example`
    });
  });

  it(`reports a missing device_code as a broken request, not an expired code`, async () => {
    // WHY: `expired_token` tells a device to start over. A client that forgot
    // the parameter has a bug, and restarting the flow would never fix it.
    const { handlers } = setup();
    const attempts: Record<string, string>[] = [
      { grant_type: DEVICE_CODE_GRANT_TYPE },
      { grant_type: DEVICE_CODE_GRANT_TYPE, device_code: `` }
    ];
    for (const body of attempts) {
      const response = await handlers.token(
        post(`https://api.test/device/token`, body)
      );
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({
        error: `invalid_request`
      });
    }
  });

  it(`answers unknown, expired and decided codes identically, so POST cannot be used to find real codes`, async () => {
    // WHY: the GET hides which codes exist. If the POST tells them apart, anyone
    // guessing user codes just asks the POST instead.
    let time = 0;
    const { handlers } = setup({ now: () => time });

    const expired = await startFlow(handlers);
    time = 901_000;
    const approved = await startFlow(handlers);
    const denied = await startFlow(handlers);
    const consumed = await startFlow(handlers);
    await decide(handlers, approved.user_code);
    await decide(handlers, denied.user_code, { approved: `false` });
    await decide(handlers, consumed.user_code);
    await handlers.token(poll(consumed.device_code));

    // What the GET says about a code it will not resolve.
    const hidden = await observed(
      await handlers.approval(
        new Request(`https://api.test/link?user_code=BCDF-GHJK`)
      )
    );
    expect(hidden.status).toBe(404);

    const codes = [`BCDF-GHJK`, expired, approved, denied, consumed].map(
      (code) => (typeof code === `string` ? code : code.user_code)
    );
    for (const code of codes) {
      for (const decision of [`true`, `false`]) {
        await expect(
          observed(await decide(handlers, code, { approved: decision }))
        ).resolves.toEqual(hidden);
      }
    }
  });

  const malformed: [string, string, string][] = [
    [`truncated JSON`, `application/json`, `{"user_code":`],
    [`an empty JSON body`, `application/json`, ``],
    [`a JSON array`, `application/json`, `["device_code"]`],
    [`a JSON string`, `application/json`, `"device_code"`],
    [`JSON null`, `application/json`, `null`],
    [`a nested JSON value`, `application/json`, `{"client_id":{"a":1}}`],
    [`a multipart body`, `multipart/form-data; boundary=x`, `--x--`],
    [`a plain-text body`, `text/plain`, `user_code=BCDF-GHJK`]
  ];

  it.each(malformed)(
    `answers %s with invalid_request on every endpoint instead of crashing or guessing`,
    async (_label, contentType, body) => {
      // WHY: a thrown parse error is an unexplained 500 from the host, and a
      // body read as the wrong type issues or decides grants from garbage.
      const { handlers } = setup();
      for (const [handler, url] of [
        [handlers.authorize, `https://api.test/device/authorize`],
        [handlers.token, `https://api.test/device/token`],
        [handlers.approval, `https://api.test/link`]
      ] as const) {
        const response = await handler(raw(url, contentType, body));
        expect(response.status).toBe(400);
        expect(response.headers.get(`cache-control`)).toBe(`no-store`);
        await expect(response.json()).resolves.toEqual({
          error: `invalid_request`
        });
      }
    }
  );

  const repeated: [string, string, string][] = [
    [
      `a repeated form parameter`,
      `application/x-www-form-urlencoded`,
      `x=1&x=2`
    ],
    [
      `one repeated with no value`,
      `application/x-www-form-urlencoded`,
      `x=1&x=`
    ],
    [`a repeated JSON member`, `application/json`, `{"x":"\\"x\\":","x":2}`]
  ];

  it.each(repeated)(
    `refuses %s on every endpoint`,
    async (_label, contentType, body) => {
      // WHY: RFC 6749 §3.1 and §3.2 forbid it, because two readers can disagree about which one counts. A filter that saw `approved=false` would have passed on what this read as an approval.
      const { handlers } = setup();
      for (const [handler, url] of [
        [handlers.authorize, `https://api.test/device/authorize`],
        [handlers.token, `https://api.test/device/token`],
        [handlers.approval, `https://api.test/link`]
      ] as const) {
        const response = await handler(raw(url, contentType, body));
        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toEqual({
          error: `invalid_request`
        });
      }
    }
  );

  it(`does not approve a request that says both yes and no`, async () => {
    // WHY: the last one used to win, so this was an approval.
    const { handlers } = setup();
    const grant = await startFlow(handlers);
    const code = encodeURIComponent(grant.user_code);

    await handlers.approval(
      raw(
        `https://api.test/link`,
        `application/x-www-form-urlencoded`,
        `user_code=${code}&approved=false&approved=true`
      )
    );
    const looked = await handlers.approval(
      new Request(`https://api.test/link?user_code=${code}&user_code=X`)
    );

    expect(looked.status).toBe(400);
    const polled = await handlers.token(poll(grant.device_code));
    await expect(polled.json()).resolves.toEqual({
      error: `authorization_pending`
    });
  });

  it(`accepts JSON whose values merely look like members`, async () => {
    // WHY: the check for repeats reads the raw text. Tripping over a quoted colon would refuse honest requests.
    const { handlers } = setup();
    const response = await handlers.authorize(
      raw(
        `https://api.test/device/authorize`,
        `application/json`,
        JSON.stringify({ client_id: `"scope":"x"`, scope: `\\":` })
      )
    );
    expect(response.status).toBe(200);
  });

  it(`stores nothing for an oversized request to the open endpoint`, async () => {
    // WHY: anyone can call this, and whatever they send is kept for ten minutes and shown to approvers. Without a cap, one client fills the store.
    const { handlers, kv } = setup();
    const oversized: Record<string, string>[] = [
      { client_id: `c`.repeat(2049) },
      { scope: `s`.repeat(4097) }
    ];
    for (const params of oversized) {
      const response = await handlers.authorize(
        post(`https://api.test/device/authorize`, params)
      );
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({
        error: `invalid_request`
      });
    }
    expect(kv.store.size).toBe(0);

    const largest = await handlers.authorize(
      post(`https://api.test/device/authorize`, {
        client_id: `c`.repeat(2048),
        scope: `s`.repeat(4096)
      })
    );
    expect(largest.status).toBe(200);
  });

  it(`stops reading a body that is too large, declared or not`, async () => {
    // WHY: the size a client declares is only a claim. Reading to the end to find out holds all of it in memory, on endpoints that need no sign-in.
    const { handlers } = setup();
    let sent = 0;
    const endless = (): Request =>
      new Request(`https://api.test/device/authorize`, {
        method: `POST`,
        headers: { "content-type": `application/x-www-form-urlencoded` },
        body: new ReadableStream({
          pull: (controller) => {
            sent += 1;
            if (sent > 1000) controller.close();
            else controller.enqueue(new Uint8Array(1024).fill(97));
          }
        }),
        duplex: `half`
      });
    const declared = new Request(`https://api.test/device/authorize`, {
      method: `POST`,
      headers: {
        "content-type": `application/x-www-form-urlencoded`,
        "content-length": `999999999`
      },
      body: `a=b`
    });

    for (const request of [endless(), declared]) {
      const response = await handlers.authorize(request);
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({
        error: `invalid_request`
      });
    }
    expect(sent).toBeLessThan(100);
  });

  it(`never reads a wrongly typed approval as consent`, async () => {
    // WHY: `String(["true"])` is `"true"`. Coercing structured values would
    // approve a sign-in from a body that never said so.
    const { handlers } = setup();
    const grant = await startFlow(handlers);

    const response = await handlers.approval(
      raw(
        `https://api.test/link`,
        `application/json`,
        JSON.stringify({ user_code: grant.user_code, approved: [`true`] })
      )
    );
    expect(response.status).toBe(400);

    const polled = await handlers.token(poll(grant.device_code));
    await expect(polled.json()).resolves.toEqual({
      error: `authorization_pending`
    });
  });

  it(`accepts a device that posts no body at all`, async () => {
    // WHY: `client_id` and `scope` are optional here, so rejecting malformed
    // bodies must not also reject a minimal device that sends none.
    const { handlers } = setup();
    const response = await handlers.authorize(
      new Request(`https://api.test/device/authorize`, { method: `POST` })
    );
    expect(response.status).toBe(200);
  });

  it(`routes by path for single-entry runtimes`, async () => {
    // WHY: a Workers `fetch` is one function. Without a router, every host
    // rewrites the same three-way path match.
    const { handlers } = setup();
    expect(
      (await handlers.fetch(post(`https://api.test/device/authorize`, {})))
        .status
    ).toBe(200);
    expect(
      (await handlers.fetch(new Request(`https://api.test/nope`))).status
    ).toBe(404);
  });
});

describe(`client_id`, () => {
  it(`refuses a poll from any client but the one the device named, and keeps the approval`, async () => {
    // WHY: RFC 8628 §3.4 requires `client_id` from a client that does not authenticate. Without the check, a device code leaked to another client is as good as its own.
    const { handlers, createSession } = setup();
    const grant = await startFlow(handlers, { client_id: `taproom-tv` });
    await decide(handlers, grant.user_code);

    const attempts: [Record<string, string>, string][] = [
      [{ client_id: `other` }, `invalid_grant`],
      [{}, `invalid_request`],
      // A parameter sent without a value counts as omitted.
      [{ client_id: `` }, `invalid_request`]
    ];
    for (const [extra, error] of attempts) {
      const response = await handlers.token(poll(grant.device_code, extra));
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({ error });
    }
    expect(createSession).not.toHaveBeenCalled();

    const own = await handlers.token(
      poll(grant.device_code, { client_id: `taproom-tv` })
    );
    expect(own.status).toBe(200);
  });

  it(`treats an empty client_id as none when the grant is made`, async () => {
    // WHY: storing the empty string would bind the grant to a client that no poll can name, so the device could never collect.
    const { handlers } = setup();
    const grant = await startFlow(handlers, { client_id: `` });
    await decide(handlers, grant.user_code);

    expect((await handlers.token(poll(grant.device_code))).status).toBe(200);
  });
});

const parseApproval = (value: unknown): string => {
  if (typeof value !== `string`) throw new TypeError(`venue is required`);
  return value;
};

describe(`approval data`, () => {
  it(`takes what was approved from the host and delivers it with the session`, async () => {
    // WHY: the handler cannot know which form fields mean anything, and the host cannot reread a body the handler has consumed.
    const { handlers, createSession } = setup({
      parseApproval,
      approvalData: ({ subject, params }) => `${subject}/${params.venue}`
    });
    const grant = await startFlow(handlers);
    await decide(handlers, grant.user_code, {
      approved: `true`,
      venue: `taproom`
    });
    await handlers.token(poll(grant.device_code));

    expect(createSession).toHaveBeenCalledWith(
      expect.objectContaining({ data: `did:plc:example/taproom` })
    );
  });

  it(`answers invalid data as the client's mistake and leaves the code usable`, async () => {
    // WHY: the data usually comes from a form. A 500 would tell the user the service is broken, and a spent code would make them start over at the screen.
    const { handlers } = setup({
      parseApproval,
      approvalData: ({ params }) => params.venue
    });
    const grant = await startFlow(handlers);

    const refused = await decide(handlers, grant.user_code);
    expect(refused.status).toBe(400);
    await expect(refused.json()).resolves.toEqual({ error: `invalid_request` });

    const accepted = await decide(handlers, grant.user_code, {
      approved: `true`,
      venue: `taproom`
    });
    expect(accepted.status).toBe(200);
  });

  it(`does not ask for data to refuse a request`, async () => {
    // WHY: a user saying no has filled nothing in, and must always be able to.
    const { handlers } = setup({
      parseApproval,
      approvalData: () => {
        throw new Error(`not needed`);
      }
    });
    const grant = await startFlow(handlers);
    const denied = await decide(handlers, grant.user_code, {
      approved: `false`
    });
    expect(denied.status).toBe(200);
  });
});

describe(`rate limiting`, () => {
  it(`counts every guess against the approver, whatever code they try`, async () => {
    // WHY: RFC 8628 §5.1 relies on a limit on attempts, because the code is short by design. The limiter used to be handed the code, and keying on it let a guesser start a fresh allowance with every guess.
    const rateLimit = vi.fn<RateLimiter>(() => false);
    const { handlers } = setup({ rateLimit });
    const lookup = new Request(`https://api.test/link?user_code=BCDF-GHJK`);

    expect((await handlers.approval(lookup)).status).toBe(429);
    expect((await decide(handlers, `WDJB-MJHT`)).status).toBe(429);

    expect(rateLimit.mock.calls).toEqual([
      [{ request: lookup, subject: `did:plc:example` }],
      [{ request: expect.any(Request), subject: `did:plc:example` }]
    ]);
  });

  it(`stops a limited caller before the code is looked at`, async () => {
    // WHY: a decision that went through and then answered 429 would be a limit in name only.
    const { handlers } = setup({ rateLimit: async () => false });
    const grant = await startFlow(handlers);
    await decide(handlers, grant.user_code);

    const polled = await handlers.token(poll(grant.device_code));
    await expect(polled.json()).resolves.toEqual({
      error: `authorization_pending`
    });
  });

  it(`refuses to start without a decision about limiting`, () => {
    // WHY: an endpoint with no limit looks exactly like one that has it until someone guesses a code. TypeScript catches the omission, and this catches it for everyone else.
    const { server } = setupServer();
    expect(() =>
      createApprovalHandler({
        server,
        authenticate: () => `a`,
        // @ts-expect-error -- what a JavaScript caller can write
        rateLimit: undefined
      })
    ).toThrow(/rateLimit/u);
  });
});

const resolve = async (
  handlers: ReturnType<typeof createHandlers>,
  userCode: string
): Promise<unknown> => {
  const response = await handlers.approval(
    new Request(
      `https://api.test/link?user_code=${encodeURIComponent(userCode)}`
    )
  );
  return response.json();
};

describe(`describeClient`, () => {
  it(`tells the approver who is asking, by a name they can recognise`, async () => {
    // WHY: RFC 8628 §5.4 wants the device described so that an impostor can be noticed. A client id is an identifier, not a description.
    const { handlers } = setup({
      describeClient: async (clientId) => ({
        name: `Name of ${clientId}`,
        uri: `https://tv.example`,
        logoUri: `https://tv.example/logo.png`
      })
    });
    const grant = await startFlow(handlers, { client_id: `demo-tv` });

    await expect(resolve(handlers, grant.user_code)).resolves.toMatchObject({
      client_id: `demo-tv`,
      client_name: `Name of demo-tv`,
      client_uri: `https://tv.example`,
      logo_uri: `https://tv.example/logo.png`
    });
  });

  it(`adds nothing for a client it does not know, or a device that named none`, async () => {
    // WHY: the page has to be able to tell an unknown client from a known one, so there must be no stand-in name.
    const { handlers } = setup({ describeClient: () => null });
    const unknown = await startFlow(handlers, { client_id: `mystery` });
    const anonymous = await startFlow(handlers);

    await expect(resolve(handlers, unknown.user_code)).resolves.toEqual({
      user_code: unknown.user_code,
      client_id: `mystery`,
      expires_in: expect.any(Number)
    });
    await expect(resolve(handlers, anonymous.user_code)).resolves.toEqual({
      user_code: anonymous.user_code,
      expires_in: expect.any(Number)
    });
  });
});

/** What a device behind a proxy, or an attacker without one, sends. */
const forwarded = (headers: Record<string, string>): Request =>
  new Request(`http://internal.lan:4321/device/authorize`, {
    method: `POST`,
    headers
  });

const linkFrom = async (
  handler: (request: Request) => Promise<Response>,
  request: Request
): Promise<{ verification_uri: string; verification_uri_complete: string }> =>
  (await handler(request)).json() as Promise<{
    verification_uri: string;
    verification_uri_complete: string;
  }>;

describe(`verification link`, () => {
  it(`cannot be changed by the request`, async () => {
    // WHY: `x-forwarded-host` is an ordinary header. Trusting it by default let anyone put their own site behind a QR this server vouched for.
    const { handlers } = setup();
    const grant = await linkFrom(
      handlers.authorize,
      forwarded({ "x-forwarded-host": `attacker.example` })
    );

    expect(grant.verification_uri).toBe(`https://example.com/link`);
    expect(grant.verification_uri_complete).toMatch(
      /^https:\/\/example\.com\/link\?user_code=/u
    );
  });

  it(`refuses to start when nothing says where the link goes`, () => {
    // WHY: it used to start, and then fail every device that asked for a code.
    const { server } = setupServer({ verificationUri: undefined });
    expect(() => createAuthorizationHandler({ server })).toThrow(
      /verificationUri/u
    );
  });

  it(`follows the request when the host opts in`, async () => {
    // WHY: behind a tunnel or a dev proxy the public address changes with every run. A QR built from a configured one points somewhere the phone cannot reach, and still looks perfectly valid.
    const { server } = setupServer({ verificationUri: undefined });
    const authorize = createAuthorizationHandler({
      server,
      verificationUri: (request) => `${forwardedOrigin(request)}/link`
    });
    const grant = await linkFrom(
      authorize,
      forwarded({
        "x-forwarded-host": `abcd.ngrok-free.app`,
        "x-forwarded-proto": `https`
      })
    );

    expect(grant.verification_uri).toBe(`https://abcd.ngrok-free.app/link`);
    expect(grant.verification_uri_complete).toContain(
      `https://abcd.ngrok-free.app/link?user_code=`
    );
  });

  it(`reads the public origin, and always returns one a URL can be built on`, () => {
    // WHY: the result is concatenated into a link. Anything but a bare origin, such as a path or credentials smuggled in the header, would change where that link leads.
    const cases: [Record<string, string>, string][] = [
      // Hops append, so the client-facing host comes first.
      [
        {
          "x-forwarded-host": `public.example, internal.lan`,
          "x-forwarded-proto": `https, http`
        },
        `https://public.example`
      ],
      // No scheme from the proxy: the request's own. Guessing https sends phones on a plain-HTTP LAN to a port nothing answers on.
      [{ "x-forwarded-host": `tunnel.example` }, `http://tunnel.example`],
      [
        {
          "x-forwarded-host": `board.local:8080`,
          "x-forwarded-proto": `http`
        },
        `http://board.local:8080`
      ],
      [
        { "x-forwarded-host": `user@evil.example/path?x=` },
        `http://evil.example`
      ],
      // Nothing usable: the address the request came in on.
      [{}, `http://internal.lan:4321`],
      [{ "x-forwarded-host": `` }, `http://internal.lan:4321`],
      [{ "x-forwarded-host": `not a host` }, `http://internal.lan:4321`],
      [
        {
          "x-forwarded-host": `public.example`,
          "x-forwarded-proto": `javascript`
        },
        `http://internal.lan:4321`
      ]
    ];
    for (const [headers, origin] of cases) {
      expect(forwardedOrigin(forwarded(headers))).toBe(origin);
    }
  });
});
