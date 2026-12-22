/**
 * Online authorization checks: the real endpoint handler, the real lease
 * logic and the real database/sync modules against an in-memory IndexedDB.
 *
 * Time is moved by replacing the clocks, so a 10-second limit does not take
 * 10 seconds to test. Browser behaviour (lock screen, tabs, service worker
 * retirement) is covered by verify-online-browser.mjs.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import Module, { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { indexedDB, IDBKeyRange } from 'fake-indexeddb';
import { online } from './authorize-stub.mjs';
import { POST } from '../api/authorize.js';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
globalThis.indexedDB = indexedDB;
globalThis.IDBKeyRange = IDBKeyRange;
// Node leaves this undefined, which the sync engine would read as offline and
// never reach the authorization check under test.
Object.defineProperty(globalThis.navigator, 'onLine', { value: true, configurable: true });

const resolveFilename = Module._resolveFilename;
Module._resolveFilename = function resolve(request, ...rest) {
  return resolveFilename.call(
    this,
    request.startsWith('@/') ? path.join(root, 'src', request.slice(2)) : request,
    ...rest,
  );
};
const ts = require('typescript');
Module._extensions['.ts'] = (module, filename) => {
  const source = fs.readFileSync(filename, 'utf8').replace(/\bimport\.meta\.env\b/g, '({})');
  module._compile(
    ts.transpileModule(source, {
      fileName: filename,
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        esModuleInterop: true,
      },
    }).outputText,
    filename,
  );
};
const load = (file) => require(path.join(root, 'src', file));

/* ------------------------------- Endpoint -------------------------------- */
const ask = (query) => POST(new Request(`http://localhost/api/authorize${query}`, { method: 'POST' }));
const granted = ask('?nonce=abcdefgh-1234');
assert.equal(granted.status, 200);
assert.match(granted.headers.get('cache-control'), /no-store/);
assert.deepEqual(await granted.json(), { authorized: true, nonce: 'abcdefgh-1234' });
for (const bad of ['', '?nonce=', '?nonce=short', `?nonce=${'x'.repeat(65)}`, '?nonce=<script>x']) {
  const refused = ask(bad);
  assert.equal(refused.status, 400, bad);
  assert.equal((await refused.json()).authorized, false);
}

/* --------------------------------- Lease --------------------------------- */
let monotonicShift = 0;
let wallShift = 0;
const monotonic = performance.now.bind(performance);
const wall = Date.now;
performance.now = () => monotonic() + monotonicShift;
Date.now = () => wall() + wallShift;
const advance = (ms) => { monotonicShift += ms; wallShift += ms; };

const { db } = load('data/db/indexedDb.ts');
const auth = load('services/onlineAuthorization.ts');
const { menuItemsRepository, expensesRepository } = load('data/repositories/index.ts');
const { syncQueueService } = load('services/syncQueueService.ts');
const { syncEngine } = load('services/sync/syncEngine.ts');
const refused = { name: 'OnlineAuthorizationError' };

assert.equal(auth.getOnlineStatus(), 'checking', 'no authorization exists before the server grants it');
await db.count('orders');
assert.equal(auth.getOnlineStatus(), 'authorized');

const before = online.requests;
await Promise.all(Array.from({ length: 20 }, () => db.count('orders')));
assert.equal(online.requests, before, 'a live lease costs no requests');

online.available = false;
advance(9_000);
await db.count('orders');
advance(1_001);
await assert.rejects(db.count('orders'), refused);
await assert.rejects(db.getAll('menuItems'), refused);
await assert.rejects(db.openDatabase(), refused);
await assert.rejects(db.transaction(['orders'], 'readwrite', () => {}), refused);
await assert.rejects(expensesRepository.create({ amount: 1 }), refused);
assert.equal(auth.getOnlineStatus(), 'locked');

online.available = true;
const restoredAt = online.requests;
await Promise.all(Array.from({ length: 20 }, () => db.count('orders')));
assert.equal(online.requests, restoredAt + 1, 'concurrent operations share one request');
assert.equal((await expensesRepository.list()).length, 0, 'refused writes are not replayed later');

// Clocks: asleep (monotonic frozen), and a wall clock wound back.
online.available = false;
wallShift += 60_000;
await assert.rejects(db.count('orders'), refused);
online.available = true;
await db.count('orders');
online.available = false;
wallShift -= 3_600_000;
await assert.rejects(db.count('orders'), refused);

/* ---------------------------- Stale responses ---------------------------- */
const stubbed = globalThis.fetch;
for (const [label, reply] of [
  ['replayed grant for another request', () => Response.json({ authorized: true, nonce: 'abcdefgh-1234' })],
  ['grant without a nonce', () => Response.json({ authorized: true })],
  ['refusal', (n) => Response.json({ authorized: false, nonce: n })],
  ['truthy but not true', (n) => Response.json({ authorized: 'yes', nonce: n })],
  ['HTML answered with 200', () => new Response('<!doctype html>')],
  ['grant body on an error status', (n) => Response.json({ authorized: true, nonce: n }, { status: 503 })],
]) {
  globalThis.fetch = async (url) => reply(new URL(url, 'http://localhost').searchParams.get('nonce'));
  await assert.rejects(db.count('orders'), refused, label);
}
// A grant that arrives late counts from when it was asked for.
globalThis.fetch = async (url, init) => { const r = await stubbed(url, init); advance(10_000); return r; };
online.available = true;
await assert.rejects(db.count('orders'), refused);
globalThis.fetch = stubbed;

/* ------------------------------- Sync queue ------------------------------ */
await menuItemsRepository.create({ name: 'Queued item', category: 'Test', isActive: 1 });
assert.equal(await syncQueueService.countByStatus('pending'), 1);
let pushes = 0;
syncEngine.setClient({
  configured: true,
  ping: async () => true,
  push: async (items) => { pushes += 1; return { ok: true, results: items.map((i) => ({ id: i.id, status: 'accepted' })) }; },
});
online.available = false;
advance(20_000);
await syncEngine.sync();
assert.equal(syncEngine.getStatus().state, 'error', 'the drain was attempted and refused');
assert.equal(pushes, 0, 'queued work is not sent while locked');
assert.equal(await syncQueueService.countByStatus('pending'), 1, 'and is not lost');
online.available = true;
await syncEngine.sync();
assert.equal(pushes, 1);
assert.equal(await syncQueueService.countByStatus('pending'), 0);

console.log('Online authorization checks passed: endpoint nonce and no-store, 10s lease, refused reads/writes/transactions while unavailable, no replay of refused writes, shared revalidation, sleep and clock changes, replayed/late/invalid answers, and sync queue held then drained.');
