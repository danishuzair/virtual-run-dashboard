/**
 * sw.js — Offline-safe Service Worker for GitHub Pages (relative paths only).
 * Uses network-first with cache fallback so deployed updates apply immediately online
 * while still working fully offline on a treadmill.
 */

const CACHE_NAME = 'virtual-run-dashboard-v8';

const PRECACHE_ASSETS = [
  './',
  './index.html',
  './css/styles.css?v=8',
  './js/app.js?v=8',
  './js/ble.js?v=8',
  './js/workout-engine.js?v=8',
  './js/storage.js?v=8',
  './js/notifications.js?v=8',
  './js/simulator.js?v=8',
  './js/session-logger.js?v=8',
  './js/sheets-sync.js?v=8',
  './manifest.json',
  './icons/icon.svg',
  './icons/icon-192.png',
  './icons/icon-512.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(PRECACHE_ASSETS))
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((key) => key !== CACHE_NAME)
          .map((key) => caches.delete(key))
      )
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  // Network-first with cache fallback so updates deploy immediately when online
  event.respondWith(
    fetch(request)
      .then((response) => {
        if (response && response.ok && response.type === 'basic') {
          const copy = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
        }
        return response;
      })
      .catch(() => caches.match(request))
  );
});
