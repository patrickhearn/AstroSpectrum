/**
 * Service worker — caches hips2fits tiles and passes TAP queries through.
 *
 * Strategy:
 *   - hips2fits tile requests: cache-first (URLs are deterministic by position)
 *   - Gaia / Simbad TAP sync queries: network-first (fast, data may change)
 */

const CACHE = 'astro-tiles-v1'

const TILE_HOST = 'alasky.cds.unistra.fr'

self.addEventListener('install', () => self.skipWaiting())
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()))

self.addEventListener('fetch', e => {
  const url = new URL(e.request.url)
  // Only intercept hips2fits tile requests — let TAP queries go straight to network
  if (url.hostname !== TILE_HOST) return

  e.respondWith(
    caches.open(CACHE).then(async cache => {
      const hit = await cache.match(e.request)
      if (hit) return hit
      const res = await fetch(e.request)
      if (res.ok) cache.put(e.request, res.clone())
      return res
    })
  )
})
