/**
 * Serves api/authorize.js outside Vercel: `vite`, `vite preview` and
 * `npm run serve`. Runs the real handler, so there is one implementation.
 * Returns true when the request was handled.
 */
import { POST } from '../api/authorize.js';

export function handleAuthorize(req, res) {
  const url = new URL(req.url ?? '/', 'http://localhost');
  if (url.pathname !== '/api/authorize') return false;

  if (req.method !== 'POST') {
    res.writeHead(405, { Allow: 'POST', 'Cache-Control': 'no-store' });
    res.end();
    return true;
  }

  const response = POST(new Request(url, { method: 'POST' }));
  void response.text().then((body) => {
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(body);
  });
  return true;
}
