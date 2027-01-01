// Only cache our static app shell. Private URLs, remote frames, media and searches stay out.
const root = self.registration.scope;
const cacheName = 'vip-pro-' + root + '-v2-9';
const assets = [
  '',
  'index.html',
  'manifest.webmanifest',
  'assets/icon.svg',
  'assets/night.svg',
  'assets/icon-192.png',
  'assets/icon-512.png',
  'css/style.css',
  'player.html',
  'js/config.js',
  'js/lines-status.js',
  'js/lib/core.js',
  'js/lib/routes.js',
  'js/lib/directory.js',
  'js/subscriptions.js',
  'js/matrix.js',
  'js/lib/library.js',
  'js/lib/catalog.js',
  'js/app.js',
  'js/player.js',
  'js/vendor/qr.js',
  'js/vendor/hls.light.min.js',
];
const paths = new Set(assets.map((path) => new URL(path, root).href));
self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(cacheName).then((c) => c.addAll([...paths])));
});
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((k) => k.startsWith('vip-pro-' + root + '-v2-') && k !== cacheName)
            .map((k) => caches.delete(k))
        )
      )
  );
});
self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || !paths.has(url.origin + url.pathname)) return;
  event.respondWith(
    fetch(req).catch(async () => {
      const c = await caches.open(cacheName);
      return (await c.match(url.origin + url.pathname)) || Response.error();
    })
  );
});
