/**
 * Real-browser verification of strict online-only operation.
 *
 * Serves the production build through a small server that applies the rewrite
 * and header rules from vercel.json and can be switched, mid-session, to:
 *
 *   paused    every request answers 503, as a paused Vercel project does
 *   apiDown   files still load but authorization does not
 *   down      connections are dropped
 *
 * Synthetic records in throwaway browser profiles only.
 *
 *   npm install --no-save puppeteer-core @sparticuz/chromium
 *   npm run build
 *   node scripts/verify-online-browser.mjs
 *
 * LEGACY_DIST=/path/to/dist (a build of the last offline-capable version)
 * additionally verifies that its service worker is retired. Without it those
 * checks are reported as skipped, never as passed.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import chromium from '@sparticuz/chromium';
import puppeteer from 'puppeteer-core';
import { handleAuthorize } from './authorize-middleware.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 4181;
const BASE = `http://127.0.0.1:${PORT}`;
const SHOTS = process.argv[2] ? path.resolve(process.argv[2]) : null;
if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const libDir = '/tmp/al2023/lib';
if (!fs.existsSync(path.join(libDir, 'libnspr4.so'))) {
  const archive = path.join(await chromiumBin(), 'al2023.tar.br');
  fs.mkdirSync('/tmp/al2023', { recursive: true });
  fs.writeFileSync('/tmp/al2023.tar', zlib.brotliDecompressSync(fs.readFileSync(archive)));
  execFileSync('tar', ['-xf', '/tmp/al2023.tar', '-C', '/tmp/al2023']);
}
async function chromiumBin() {
  let dir = path.dirname(fileURLToPath(import.meta.resolve('@sparticuz/chromium')));
  while (!fs.existsSync(path.join(dir, 'bin'))) dir = path.dirname(dir);
  return path.join(dir, 'bin');
}

/* ------------------------------- Test server ------------------------------ */
const TYPES = {
  '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.txt': 'text/plain', '.webmanifest': 'application/manifest+json',
};
const rules = JSON.parse(fs.readFileSync(path.join(root, 'vercel.json'), 'utf8'));
const matches = (source, pathname) => new RegExp(`^${source}$`).test(pathname);
let mode = 'up';
let served = path.join(root, 'dist');
let heartbeats = 0;

const server = createServer((req, res) => {
  const { pathname } = new URL(req.url, BASE);
  if (mode === 'down') return req.socket.destroy();
  if (pathname === '/api/authorize') heartbeats += 1;
  if (mode === 'paused' || (mode === 'apiDown' && pathname.startsWith('/api/'))) {
    res.writeHead(503, { 'Content-Type': 'text/plain', 'X-Vercel-Error': 'DEPLOYMENT_PAUSED' });
    return res.end('DEPLOYMENT_PAUSED');
  }
  if (handleAuthorize(req, res)) return undefined;

  for (const rule of rules.headers) {
    if (matches(rule.source, pathname)) rule.headers.forEach((h) => res.setHeader(h.key, h.value));
  }
  let file = path.join(served, pathname);
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    const rewrite = rules.rewrites.find((r) => matches(r.source, pathname));
    if (!rewrite) { res.writeHead(404); return res.end(); }
    file = path.join(served, rewrite.destination);
  }
  res.setHeader('Content-Type', TYPES[path.extname(file)] ?? 'application/octet-stream');
  return res.end(fs.readFileSync(file));
});
await new Promise((r) => server.listen(PORT, '127.0.0.1', r));

/* --------------------------------- Helpers -------------------------------- */
let checks = 0;
function check(ok, label) {
  if (!ok) throw new Error(`FAILED: ${label}`);
  checks += 1;
  console.log(`PASS  ${label}`);
}
const browser = await puppeteer.launch({
  executablePath: await chromium.executablePath(),
  args: [...chromium.args, '--no-sandbox', '--disable-dev-shm-usage'],
  headless: true,
  env: { ...process.env, LD_LIBRARY_PATH: libDir },
});
process.on('exit', () => browser.process()?.kill());
const pageErrors = [];

async function open(context, url = '/') {
  const page = await context.newPage();
  page.on('pageerror', (e) => pageErrors.push(e.message));
  await page.setViewport({ width: 1440, height: 900 });
  await page.goto(BASE + url, { waitUntil: 'load' });
  return page;
}
const text = (page, value, timeout = 15000) =>
  page.waitForFunction((v) => document.body.innerText.includes(v), { timeout, polling: 100 }, value);
const locked = (page) => page.evaluate(() => Boolean(document.querySelector('#online-lock')?.open));
const untilLocked = (page, timeout = 15000) =>
  page.waitForFunction(() => document.querySelector('#online-lock')?.open, { timeout, polling: 50 });
const untilUnlocked = (page, timeout = 15000) =>
  page.waitForFunction(() => document.querySelector('#online-lock') && !document.querySelector('#online-lock').open, { timeout, polling: 50 });
/** Script-driven click: ignores the lock screen, as page code or devtools would. */
const forceClick = (page, label) => page.evaluate((t) => {
  const b = [...document.querySelectorAll('button')].find((x) => x.textContent.trim() === t);
  if (!b) throw new Error(`missing button ${t}`);
  b.click();
}, label);
const count = (page, store) => page.evaluate((name) => new Promise((resolve, reject) => {
  const r = indexedDB.open('pos-db');
  r.onerror = () => reject(r.error);
  r.onsuccess = () => {
    const q = r.result.transaction(name).objectStore(name).count();
    q.onsuccess = () => { r.result.close(); resolve(q.result); };
  };
}), store);
const leftovers = (page) => page.evaluate(async () => ({
  workers: (await navigator.serviceWorker.getRegistrations()).length,
  caches: (await caches.keys()).length,
}));

async function signUpAndSeed(page) {
  await page.waitForSelector('input[name="newUsername"]');
  await page.type('input[name="displayName"]', 'Synthetic Verifier');
  await page.type('input[name="newUsername"]', 'verifier');
  await page.type('input[name="newPassword"]', 'isolated-test-password');
  await page.type('input[name="confirmPassword"]', 'isolated-test-password');
  await page.click('button[type="submit"]');
  await page.waitForSelector('input[name="password"]');
  // The form prefills the username that was just created.
  await page.$eval('input[name="username"]', (input) => input.select());
  await page.type('input[name="username"]', 'verifier');
  await page.type('input[name="password"]', 'isolated-test-password');
  await page.click('button[type="submit"]');
  await page.waitForSelector('#main-content');
  await page.evaluate(() => new Promise((resolve, reject) => {
    const now = new Date().toISOString();
    const base = (id) => ({ id, createdAt: now, updatedAt: now, deletedAt: null, rev: 1 });
    const r = indexedDB.open('pos-db');
    r.onerror = () => reject(r.error);
    r.onsuccess = () => {
      const tx = r.result.transaction(['restaurant', 'menuItems', 'itemPrices', 'settings'], 'readwrite');
      tx.oncomplete = () => { r.result.close(); resolve(); };
      tx.onerror = () => reject(tx.error);
      tx.objectStore('restaurant').put({ ...base('restaurant-profile'), name: 'Synthetic Kitchen', logo: null, banner: null, tagline: '', address: '1 Test Road', phone: '555-0000', email: '', receiptInfo: '', receiptFooter: '', taxPercent: 0, taxInclusive: false });
      tx.objectStore('menuItems').put({ ...base('item-1'), name: 'Test Burger', description: '', category: 'Mains', image: null, isActive: 1, tracksInventory: 0, variantKind: 'size', discountPercent: null });
      tx.objectStore('itemPrices').put({ ...base('price-1'), menuItemId: 'item-1', label: 'Large', price: 10000, isDefault: 1 });
      tx.objectStore('settings').put({ ...base('tour.completed.verifier'), value: true });
      tx.objectStore('settings').put({ ...base('setup.completed'), value: true });
    };
  }));
}
async function addToCart(page) {
  await page.waitForSelector('button[aria-label^="Add Test Burger"]');
  await page.waitForFunction(() => !document.querySelector('#app-boot'));
  await page.click('button[aria-label^="Add Test Burger"]');
}
/** Count the receipt documents the application creates for printing. */
const watchPrinting = (page) => page.evaluate(() => {
  window.__printJobs = 0;
  new MutationObserver((changes) => {
    for (const { addedNodes } of changes) {
      for (const node of addedNodes) {
        if (node.title === 'Thermal receipt print document') window.__printJobs += 1;
      }
    }
  }).observe(document.body, { childList: true });
});
const shot = (page, name) => (SHOTS ? page.screenshot({ path: path.join(SHOTS, `${name}.png`) }) : null);

/* --------------------------- 1. Normal online use ------------------------- */
console.log('\n# 1. Normal online access');
const context = await browser.createBrowserContext();
const page = await open(context);
await signUpAndSeed(page);
await page.goto(`${BASE}/`, { waitUntil: 'load' });
await addToCart(page);
await forceClick(page, 'Complete order');
await text(page, 'Print Customer');
check((await count(page, 'orders')) === 1, 'sign-up, sign-in and an order work normally');
check(!(await locked(page)), 'no lock screen while online');
await watchPrinting(page);
await forceClick(page, 'Print Customer');
await page.waitForFunction(() => window.__printJobs === 1);
check(true, 'the receipt prints while authorized');
for (const route of ['sales', 'dashboard', 'menu', 'reports']) {
  const response = await page.goto(`${BASE}/${route}`, { waitUntil: 'load' });
  await page.waitForSelector('#main-content');
  check(response.status() === 200 && response.headers()['cache-control'] === 'no-store',
    `/${route} reloads from the server with no-store`);
}
await sleep(500);
let left = await leftovers(page);
check(left.workers === 0 && left.caches === 0, 'no service worker or application cache exists');

/* --------------------------- 2. Internet disconnection -------------------- */
console.log('\n# 2. Internet disconnection');
await page.goto(`${BASE}/`, { waitUntil: 'load' });
await addToCart(page);
let since = Date.now();
await page.setOfflineMode(true);
await untilLocked(page);
let took = Date.now() - since;
check(took <= 10_300, `locks after disconnection (${(took / 1000).toFixed(1)}s, limit 10s)`);
await shot(page, 'locked');
const hit = await page.evaluate(() => {
  const b = [...document.querySelectorAll('button')].find((x) => x.textContent.trim() === 'Complete order');
  const r = b.getBoundingClientRect();
  return Boolean(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)?.closest('#online-lock'));
});
check(hit, 'the lock screen covers the operational controls');
for (let i = 0; i < 3; i += 1) await page.keyboard.press('Escape');
await sleep(100);
check(await locked(page), 'Escape does not dismiss it');
await forceClick(page, 'Complete order');
await sleep(1500);
check((await count(page, 'orders')) === 1, 'a scripted "Complete order" while locked records nothing');
await page.setOfflineMode(false);
await untilUnlocked(page);
check(true, 'resumes automatically when the connection returns');
await sleep(1000);
check((await count(page, 'orders')) === 1, 'the refused order is not submitted later by itself');
await page.waitForFunction(() => [...document.querySelectorAll('button')].some((b) => b.textContent.trim() === 'Complete order' && !b.disabled));
await forceClick(page, 'Complete order');
await text(page, 'Print Customer');
check((await count(page, 'orders')) === 2, 'the order in progress was kept and completes once online');

/* ------------------- 3. Backend unavailable, files still served ----------- */
console.log('\n# 3. Backend unavailable');
mode = 'apiDown';
since = Date.now();
await untilLocked(page);
took = Date.now() - since;
check(took <= 10_300, `locks when only authorization fails (${(took / 1000).toFixed(1)}s)`);
await watchPrinting(page);
await forceClick(page, 'Print Customer');
await sleep(1500);
check(await page.evaluate(() => window.__printJobs === 0), 'a scripted print while locked prints nothing');

/* ----- 5/6/8. Refresh, cached assets and stored data cannot restore it ---- */
console.log('\n# 5, 6, 8. Refresh, cached assets, stored data');
await page.evaluate(() => {
  for (const key of ['authorized', 'online', 'pos.online', 'pos.authorized']) localStorage.setItem(key, 'true');
});
const fromCache = [];
page.on('response', (r) => { if (r.fromCache()) fromCache.push(r.url()); });
await page.reload({ waitUntil: 'load' });
await untilLocked(page);
check(fromCache.some((u) => /assets\/index-.*\.js/.test(u)), 'the application bundle really was executed from the browser cache');
check(await page.evaluate(() => localStorage.getItem('pos.auth.session') !== null), 'a valid stored session and populated database are present');
check(await page.evaluate(() => document.querySelector('#root').childElementCount === 0), 'yet the application does not mount and shows no data');
mode = 'up';
await untilUnlocked(page);
await page.waitForSelector('#main-content');
check(true, 'the same page starts normally once authorization succeeds');

/* ------------------- 4 + 9. Deployment paused, several tabs --------------- */
console.log('\n# 4, 9. Deployment paused with several tabs open');
const tabs = [page, await open(context, '/sales'), await open(context, '/menu')];
for (const tab of tabs) await tab.waitForSelector('#main-content');
await page.goto(`${BASE}/`, { waitUntil: 'load' });
await addToCart(page);
mode = 'paused';
since = Date.now();
await Promise.all(tabs.map((tab) => untilLocked(tab)));
took = Date.now() - since;
check(took <= 10_300, `all ${tabs.length} already-open tabs lock (${(took / 1000).toFixed(1)}s)`);
await forceClick(page, 'Complete order');
await sleep(1000);
check((await count(page, 'orders')) === 2, 'a previously opened tab cannot record an order');
const refreshed = await tabs[2].reload({ waitUntil: 'load' });
check(refreshed.status() === 503, 'refreshing shows the platform\'s 503, not a cached application');
mode = 'down';
// Depending on timing Chromium rejects the reload or lands on its error page.
await tabs[1].reload({ waitUntil: 'load' }).catch(() => {});
const landed = await tabs[1].evaluate(() => ({ href: location.href, app: Boolean(document.querySelector('#root')) }));
check(landed.href.startsWith('chrome-error:') && !landed.app, 'refreshing with no server at all gives the browser error page');

/* -------------------------- 10. Deployment restored ----------------------- */
console.log('\n# 10. Deployment restored');
mode = 'up';
await untilUnlocked(page);
await forceClick(page, 'Complete order');
await text(page, 'Print Customer');
check((await count(page, 'orders')) === 3, 'the open tab resumes and completes its order without a refresh');
await tabs[2].goto(`${BASE}/menu`, { waitUntil: 'load' });
await text(tabs[2], 'Test Burger');
check(true, 'refreshed tabs load normally with their records intact');
await tabs[1].close();
await tabs[2].close();

/* ----------------------------- N. Background tab -------------------------- */
console.log('\n# Background tabs');
const setHidden = (value) => page.evaluate((hidden) => {
  Object.defineProperty(document, 'hidden', { value: hidden, configurable: true });
  document.dispatchEvent(new Event('visibilitychange'));
}, value);
await setHidden(true);
await sleep(6_000);
const quiet = heartbeats;
await sleep(9_000);
check(heartbeats === quiet, 'a hidden tab sends no heartbeats');
await page.evaluate(() => {
  window.__flashes = 0;
  new MutationObserver(() => { window.__flashes += 1; })
    .observe(document.querySelector('#online-lock'), { attributes: true, attributeFilter: ['open'] });
});
await setHidden(false);
await sleep(500);
check(heartbeats > quiet && (await page.evaluate(() => window.__flashes)) === 0,
  'returning to it re-validates at once, without flashing the lock screen');
await setHidden(true);
await sleep(11_000);
mode = 'paused';
await setHidden(false);
await untilLocked(page, 5000);
check(true, 'returning to it after a pause locks it immediately');
mode = 'up';
await untilUnlocked(page);

/* ------------------------------ 11. Overhead ------------------------------ */
console.log('\n# 11. Overhead');
await sleep(1000);
await page.evaluate(() => {
  window.__mutations = 0;
  new MutationObserver((list) => { window.__mutations += list.length; })
    .observe(document.querySelector('#root'), { subtree: true, childList: true, attributes: true, characterData: true });
});
const beats = heartbeats;
const cpu = async () => (await page.metrics()).TaskDuration;
const cpuBefore = await cpu();
await sleep(20_000);
const used = ((await cpu()) - cpuBefore) * 1000;
const sent = heartbeats - beats;
check(sent >= 3 && sent <= 5, `heartbeat rate is about one per 5s (${sent} in 20s)`);
check((await page.evaluate(() => window.__mutations)) === 0, 'heartbeats cause no application re-render');
console.log(`INFO  main-thread time over 20s idle: ${used.toFixed(1)}ms`);
await context.close();

/* ------------------ 7. Upgrade from the offline-capable build ------------- */
console.log('\n# 7. Retiring the old service worker');
if (!process.env.LEGACY_DIST) {
  console.log('SKIPPED  set LEGACY_DIST to verify the upgrade path');
} else {
  const old = await browser.createBrowserContext();
  served = path.resolve(process.env.LEGACY_DIST);
  const tab = await open(old);
  await signUpAndSeed(tab);
  await tab.waitForFunction(() => navigator.serviceWorker.controller !== null, { timeout: 30000 });
  await sleep(1500);
  mode = 'paused';
  await tab.goto(`${BASE}/`, { waitUntil: 'load' });
  await addToCart(tab);
  await forceClick(tab, 'Complete order');
  await text(tab, 'Print Customer');
  check((await count(tab, 'orders')) === 1, 'defect reproduced: the old build records an order while paused');

  mode = 'up';
  const second = await open(old, '/sales');
  await second.waitForSelector('#main-content');
  served = path.join(root, 'dist');
  await tab.goto(`${BASE}/`, { waitUntil: 'load' }).catch(() => {});
  for (const t of [tab, second]) {
    await t.waitForFunction(() => document.querySelector('#online-lock'), { timeout: 30000, polling: 200 });
  }
  check(true, 'one online visit moves every open tab to the new build');
  await tab.waitForSelector('#main-content');
  await sleep(500);
  left = await leftovers(tab);
  check(left.workers === 0 && left.caches === 0, 'the old worker and its caches are gone');
  check((await count(tab, 'orders')) === 1 && (await count(tab, 'menuItems')) === 1, 'business records survived the upgrade');
  mode = 'paused';
  await untilLocked(tab);
  check((await tab.reload({ waitUntil: 'load' })).status() === 503, 'the upgraded browser can no longer open the application while paused');
  await old.close();
}

check(pageErrors.length === 0, `no uncaught page errors${pageErrors.length ? `: ${pageErrors.join(' | ')}` : ''}`);
console.log(`\n${checks} checks passed.`);
await browser.close();
server.close();
process.exit(0);
