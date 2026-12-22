/**
 * Lets the Node test suites reach the online authorization endpoint without
 * a running server, by routing it to the real handler.
 *
 * The application has no test bypass: outside a browser the guard still asks
 * for authorization, and this is what answers. Set `online.available` to
 * false to simulate a paused deployment.
 */
import { POST } from '../api/authorize.js';

export const online = { available: true, requests: 0 };

const nativeFetch = globalThis.fetch;

globalThis.fetch = async (input, init) => {
  const url = String(input?.url ?? input);
  if (!url.startsWith('/api/authorize')) return nativeFetch(input, init);
  online.requests += 1;
  if (!online.available) return new Response('DEPLOYMENT_PAUSED', { status: 503 });
  return POST(new Request(new URL(url, 'http://localhost'), { method: init?.method }));
};
