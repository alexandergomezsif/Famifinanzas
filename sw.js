// =============================================
// FAMIFINANZAS - SERVICE WORKER (PWA)
// Estrategia: RED PRIMERO para los archivos de la app (siempre la última versión si hay internet),
// copia guardada solo cuando no hay conexión. La librería de gráficos (CDN) se sirve desde la copia.
// =============================================
const CACHE_NAME = 'famifinanzas-v3.12.0';
const ASSETS = [
  './',
  './index.html',
  './css/style.css',
  './js/engines.js',
  './js/app.js',
  './js/cloud-sync.js',
  './logofamiliaicono.png',
  './manifest.json',
  'https://cdn.jsdelivr.net/npm/chart.js@4.4.1/dist/chart.umd.min.js'
];

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE_NAME).then(cache => Promise.all(
      ASSETS.map(url => cache.add(url).catch(err => console.warn('SW: no se pudo guardar', url, err)))
    ))
  );
  self.skipWaiting();
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE_NAME).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', event => {
  const req = event.request;
  const url = req.url;
  // Nunca interceptar la sincronización con Google (POST, respuestas dinámicas) ni otros métodos
  if (req.method !== 'GET' || url.includes('script.google.com') || url.includes('script.googleusercontent.com') || url.startsWith('chrome-extension')) {
    return;
  }
  const mismoOrigen = new URL(url).origin === self.location.origin;

  if (!mismoOrigen) {
    // CDN (Chart.js, fuentes): copia guardada primero
    event.respondWith(
      caches.match(req).then(cached => cached || fetch(req).then(res => {
        if (res.ok) { const c = res.clone(); caches.open(CACHE_NAME).then(cache => cache.put(req, c)); }
        return res;
      }))
    );
    return;
  }

  // Archivos de la app: red primero, copia si no hay internet
  event.respondWith(
    fetch(req, { cache: 'no-store' }).then(res => {
      if (res.ok) { const c = res.clone(); caches.open(CACHE_NAME).then(cache => cache.put(req, c)); }
      return res;
    }).catch(() => caches.match(req, { ignoreSearch: true }).then(cached => cached || caches.match('./index.html')))
  );
});
