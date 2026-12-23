import type { APIRoute } from "astro";
import { createApprovalHandler } from "@saeris/hanko/handlers";
import {
  authenticate,
  describeClient,
  hanko,
  sameOrigin
} from "../../lib/hanko.js";
import { createRateLimiter } from "../../lib/rate-limit.js";

const handler = createApprovalHandler({
  server: hanko,
  authenticate,
  describeClient,
  rateLimit: createRateLimiter()
});

export const GET: APIRoute = async ({ request }) => handler(request);

/**
 * Approving is the state-changing half, so it gets the CSRF check.
 *
 * The session cookie proves the request came from your BROWSER; the Origin
 * proves it came from your PAGE. Both matter: without this, any site could
 * POST an approval and your cookie would ride along.
 */
export const POST: APIRoute = async ({ request, url }) =>
  sameOrigin(request, url)
    ? handler(request)
    : Response.json({ error: `invalid_origin` }, { status: 403 });
