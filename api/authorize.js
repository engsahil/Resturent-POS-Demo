/**
 * Online authorization endpoint (Vercel Function, no dependencies).
 *
 * The application only operates while this endpoint keeps answering. It runs
 * in the SAME deployment as the application on purpose: the client fails
 * closed, so pausing or removing the deployment - which makes Vercel answer
 * 503 for functions as well as pages - withdraws authorization by itself.
 * There is no flag to flip and no second service to keep in step.
 *
 * `nonce` is chosen by the client for each request and echoed back, so an
 * answer that was cached, replayed or served by a proxy for some earlier
 * request can never authorize a later one. POST keeps the exchange out of
 * browser and CDN caches in the first place.
 */

const HEADERS = { 'Cache-Control': 'no-store, max-age=0' };
const NONCE = /^[\w-]{8,64}$/;

export function POST(request) {
  const nonce = new URL(request.url, 'http://localhost').searchParams.get('nonce');

  if (!nonce || !NONCE.test(nonce)) {
    return Response.json(
      { authorized: false, error: 'invalid_nonce' },
      { status: 400, headers: HEADERS },
    );
  }

  return Response.json({ authorized: true, nonce }, { headers: HEADERS });
}
