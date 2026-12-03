# Transport timetable API Worker

This Cloudflare Worker keeps the Auckland Transport subscription keys out of the GitHub Pages files. It accepts read-only requests from the Crystal-Cobble GitHub Pages site, local development servers, and the standard origins used by packaged Android/iOS web apps. It forwards the GTFS, realtime, and train vehicle-assignment endpoints used by the site, plus AT Mobile's public vehicle-promotions feed, and caches successful responses at Cloudflare's edge.

Deployed endpoint: `https://transport-timetable-api.baileylivingstonnz.workers.dev`

The deployed Worker requires these encrypted Cloudflare secrets:

- `AT_GTFS_KEY`
- `AT_REALTIME_KEY`
- `AT_TIMETABLE_KEY`

All three pages (`index.html`, `live.html`, and `map.html`) already use this shared Worker, so subscription keys stay out of browser-visible HTML. GTFS requests try configured keys in this order:

1. `AT_GTFS_KEY`
2. `AT_GTFS_KEY_SECONDARY`
3. `AT_GTFS_KEY_BACKUP_PRIMARY`
4. `AT_GTFS_KEY_BACKUP_SECONDARY`

The Worker advances to the next key when Auckland Transport returns `401`, `403`, or `429`, or returns a successful HTTP status with no usable GTFS `data` payload. Empty `data` arrays remain valid results. The secondary and backup secrets are optional. Set the two backup values as encrypted Worker secrets from the `worker` directory with `npx wrangler secret put AT_GTFS_KEY_BACKUP_PRIMARY` and `npx wrangler secret put AT_GTFS_KEY_BACKUP_SECONDARY`, then deploy with `npx wrangler deploy`.

The `/vehicle-promotions` endpoint proxies AT Mobile's public `BikesOnBus` promotion feed; it requires no additional secret.

The `/serviceinfo/v1/vehicles/byTripId/{tripId}` endpoint proxies AT's assigned-vehicle list for a trip using `AT_TIMETABLE_KEY`. The departure board follows AT's site and counts three carriages per returned vehicle.

Set `apiBase` in `js/beta-api-config.js` to the Worker's HTTPS URL. Never add subscription keys to this repository, client pages, or a Wrangler `vars` section.
