/**
 * Retires the offline service worker shipped by earlier versions.
 *
 * Those versions registered /sw.js, precached the whole application and
 * served it cache-first, which kept it running with no deployment behind it.
 * Browsers that still have that worker re-fetch this file on their next
 * online visit; it then deletes the caches, unregisters itself and reloads
 * open tabs so they leave the cached build.
 *
 * It has no fetch handler and caches nothing. Business data (IndexedDB) is
 * not touched. KEEP THIS FILE: deleting it strands any device that has not
 * been back online since the upgrade on its old, offline-capable copy.
 */

self.addEventListener('install', () => self.skipWaiting());

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys.filter((key) => key.startsWith('pos-')).map((key) => caches.delete(key)),
      );
      await self.clients.claim();
      const windows = await self.clients.matchAll({ type: 'window' });
      await self.registration.unregister();
      await Promise.all(
        windows.map((client) => client.navigate(client.url).catch(() => {})),
      );
    })(),
  );
});
