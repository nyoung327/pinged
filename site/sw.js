// Lets Pinged open without a signal (training mode still works). Online, you always get the newest version.
const CACHE = "pinged-10";
const SHELL = ["/", "/manifest.webmanifest", "/icons/icon-192.png"];
const LIBS = ["https://unpkg.com/leaflet@1.9.4/dist/leaflet.css", "https://unpkg.com/leaflet@1.9.4/dist/leaflet.js"];

self.addEventListener("install", e => {
  e.waitUntil((async () => {
    const c = await caches.open(CACHE);
    await c.addAll(SHELL);
    await Promise.allSettled(LIBS.map(u => c.add(new Request(u, { mode: "cors" }))));
    await self.skipWaiting();
  })());
});
self.addEventListener("activate", e => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k.startsWith("pinged-") && k !== CACHE) await caches.delete(k);
    await self.clients.claim();
  })());
});
self.addEventListener("fetch", e => {
  const r = e.request, u = new URL(r.url);
  if (r.method !== "GET") return;
  if (u.origin === location.origin) {
    if (r.mode === "navigate") {
      if (u.pathname !== "/" && !u.pathname.startsWith("/j/")) return; // other pages always come from the server
      e.respondWith((async () => {
        try {
          const res = await fetch(r);
          if (res.ok && u.pathname === "/") { const copy = res.clone(); e.waitUntil(caches.open(CACHE).then(c => c.put("/", copy))); }
          return res;
        } catch (err) { return (await caches.match("/")) || Response.error(); }
      })());
    } else if (u.pathname.startsWith("/icons/") || u.pathname === "/manifest.webmanifest") {
      e.respondWith(fetch(r).catch(async () => (await caches.match(r)) || Response.error()));
    }
    return;
  }
  // map library and fonts never change at a given address: use the saved copy first. Map tiles are left to the browser.
  if (u.hostname === "unpkg.com" || u.hostname === "fonts.googleapis.com" || u.hostname === "fonts.gstatic.com") {
    e.respondWith((async () => {
      const hit = await caches.match(r); if (hit && (hit.type !== "opaque" || r.mode === "no-cors")) return hit;
      const res = await fetch(r);
      if (res.ok || res.type === "opaque") { const copy = res.clone(); e.waitUntil(caches.open(CACHE).then(c => c.put(r, copy))); }
      return res;
    })());
  }
});
