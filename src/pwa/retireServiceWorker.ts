/**
 * Remove what earlier, offline-capable versions left in the browser.
 *
 * No service worker is registered any more. public/sw.js retires the old one
 * from the browser's side; this covers a page that is already running the
 * current build. Only the application's own caches are deleted - IndexedDB
 * and localStorage are untouched.
 */
export async function retireServiceWorker(): Promise<void> {
  try {
    if ('serviceWorker' in navigator) {
      const registrations = await navigator.serviceWorker.getRegistrations();
      await Promise.all(registrations.map((r) => r.unregister()));
    }
    if ('caches' in window) {
      const keys = await caches.keys();
      await Promise.all(
        keys.filter((key) => key.startsWith('pos-')).map((key) => caches.delete(key)),
      );
    }
  } catch {
    /* cleanup is best effort and must never affect startup */
  }
}
