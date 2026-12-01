/**
 * Service worker — lets SafeScribe open and work offline.
 *
 * Caches only static files: the app shell, vendored libraries and the
 * versioned Firebase SDK scripts. Notes are never cached here; Firestore keeps
 * its own encrypted offline copy in IndexedDB. The vault password and key are
 * never written anywhere.
 */
const CACHE_NAME = "safescribe-r3-1";

const APP_SHELL = [
  "./",
  "./index.html",
  "./style.css",
  "./app.js",
  "./crypto.js",
  "./bio.js",
  "./blocks.js",
  "./drawing.js",
  "./tools.js",
  "./firebase.js",
  "./manifest.json",
  "./icon.svg",
  "./vendor/editorjs.umd.js",
  "./vendor/header.umd.js",
  "./vendor/editorjs-list.umd.js"
];

const FIREBASE_SDK = /^https:\/\/www\.gstatic\.com\/firebasejs\//;

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(CACHE_NAME).then((c) => c.addAll(APP_SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);

  // Firebase SDK files are versioned and never change: cache-first.
  if (FIREBASE_SDK.test(req.url)) {
    event.respondWith(
      caches.match(req).then((hit) => hit || fetch(req).then((res) => {
        if (res.ok) { const copy = res.clone(); caches.open(CACHE_NAME).then((c) => c.put(req, copy)); }
        return res;
      }))
    );
    return;
  }

  // Everything else that is not our own file (auth, Firestore, Google APIs): network only.
  if (url.origin !== self.location.origin) return;

  // Our own files: network-first so updates show up immediately, cache as offline fallback.
  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res.ok && res.type === "basic") { const copy = res.clone(); caches.open(CACHE_NAME).then((c) => c.put(req, copy)); }
        return res;
      })
      .catch(() => caches.match(req, { ignoreSearch: true }).then((hit) => hit || caches.match("./index.html")))
  );
});
