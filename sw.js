// NEUROX service worker: shows alerts when the site is closed.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));
// empty fetch handler: browsers need one before they offer "install app"; pages still load from the network
self.addEventListener('fetch', () => {});

self.addEventListener('push', event => {
  event.waitUntil((async () => {
    const open = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    // a visible page already shows the alert on screen, so skip the system one
    if (open.some(c => c.visibilityState === 'visible')) return;
    let data = {};
    try { data = event.data.json(); } catch (e) { /* empty or plain-text push */ }
    await self.registration.showNotification(data.title || 'NEUROX // CSE-03', {
      body: data.body || '',
      tag: data.tag || 'neurox',
      data: { url: data.url || 'homepage.html' }
    });
  })());
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  const url = (event.notification.data && event.notification.data.url) || 'homepage.html';
  event.waitUntil((async () => {
    const list = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    if (list.length) return list[0].focus();
    return self.clients.openWindow(url);
  })());
});
