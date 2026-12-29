const CACHE_NAME = "parkpulse-2.2.7";
const VERSION = "2.2.7";
const SHELL = ["./", "./index.html", `./manifest.webmanifest?v=${VERSION}`, "./version.json",
  ...["app", "api", "data", "catalog", "store", "push", "config", "seasonal", "snow"].map(name => `./assets/js/${name}.js?v=${VERSION}`),
  `./assets/css/app.css?v=${VERSION}`,
  ...["icon-192", "icon-512", "apple-touch-icon"].map(name => `./assets/icons/${name}.png?v=${VERSION}`)
];
const PARK_PHOTOS = ["magic-kingdom", "epcot", "hollywood-studios", "animal-kingdom",
  "disneyland", "california-adventure"]
  .map(name => `./assets/parks/${name}.jpg`);
self.addEventListener("install", event => event.waitUntil((async () => {
  const cache = await caches.open(CACHE_NAME);
  await cache.addAll(SHELL.map(url => new Request(url, { cache: "reload" })));
  // Photos are optional. A failed image must never prevent an app update.
  await Promise.allSettled(PARK_PHOTOS.map(path => cache.add(path)));
})()));
self.addEventListener("message", event => {
  if (event.data?.type === "SKIP_WAITING") self.skipWaiting();
});
self.addEventListener("activate", event => event.waitUntil(
  caches.keys().then(keys => Promise.all(keys.filter(key => /^parkpulse-\d+\.\d+\.\d+(?:-preview\.\d+)?$/.test(key) && key !== CACHE_NAME).map(key => caches.delete(key))))
    .then(() => self.clients.claim())
));
self.addEventListener("fetch", event => {
  if (event.request.method !== "GET" || new URL(event.request.url).origin !== location.origin) return;
  const url = new URL(event.request.url);
  // The staging PWA and API share an origin. Never let the offline shell
  // cache retain JSON responses: an old park response can otherwise make
  // every ride appear stale and hide operating-status dots indefinitely.
  // Applies equally to public API, health, and VAPID key endpoints.
  if (url.pathname.startsWith("/api/") ||
      url.pathname === "/health" ||
      url.pathname === "/vapid-key" ||
      url.pathname.startsWith("/subscriptions")) {
    event.respondWith(fetch(event.request, { cache: "no-store" }));
    return;
  }
  if (url.pathname.endsWith("/version.json")) {
    event.respondWith(fetch(event.request, { cache: "no-store" }));
    return;
  }
  event.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME);
    if (event.request.mode === "navigate") {
      try {
        const response = await fetch(event.request);
        if (response.ok) return response;
        return await cache.match("./index.html") || response;
      } catch { return await cache.match("./index.html") || Response.error(); }
    }
    const cached = await cache.match(event.request);
    if (cached) return cached;
    const response = await fetch(event.request);
    // Only shell assets and known park photography belong in this cache. Never let an
    // optional cache write turn a successful network response into an error.
    if (response.ok && response.type !== "opaque" &&
        [...SHELL, ...PARK_PHOTOS].some(path => new URL(path, self.registration.scope).href === url.href)) {
      await cache.put(event.request, response.clone()).catch(() => {});
    }
    return response;
  })());
});
self.addEventListener("push", e => { let p={}; try { p=e.data?.json()||{}; } catch { p={body:e.data?.text()||"Ride update"}; } e.waitUntil(self.registration.showNotification(p.title||"ParkPulse", { body:p.body||"One of your watches changed.", icon:"./assets/icons/icon-192.png?v=2.2.7", tag:p.tag||"parkpulse", renotify:Boolean(p.renotify), data:{url:p.url||"./"} })); });
self.addEventListener("notificationclick", event => {
  event.notification.close();
  const scope = new URL(self.registration.scope);
  let target = scope.href;
  try {
    const link = new URL(event.notification.data?.url || "./", scope);
    if (link.origin === scope.origin && link.pathname === scope.pathname && !link.username && !link.password) {
      target = link.href;
    }
  } catch { /* Fall back to the app for an invalid notification link. */ }
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    const client = windows.find(window => window.url.startsWith(self.registration.scope));
    if (client) {
      try {
        const navigated = await client.navigate(target);
        if (navigated) return await navigated.focus();
      } catch { /* Open a fresh window when the old one can no longer navigate. */ }
    }
    return self.clients.openWindow?.(target);
  })());
});
