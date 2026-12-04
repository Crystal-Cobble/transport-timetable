# Transport timetable API Worker

This Cloudflare Worker keeps the Auckland Transport subscription keys out of the GitHub Pages files. It accepts read-only requests from the Crystal-Cobble GitHub Pages site, local development servers, and the standard origins used by packaged Android/iOS web apps. It forwards the GTFS, realtime, and train vehicle-assignment endpoints used by the site, plus AT Mobile's public vehicle-promotions feed, and caches successful responses at Cloudflare's edge.

Deployed endpoint: `https://transport-timetable-api.baileylivingstonnz.workers.dev`

Required encrypted Cloudflare Worker secrets:

- `AT_GTFS_KEY`
- `AT_REALTIME_KEY`
- `AT_TIMETABLE_KEY`

Optional GTFS fallback secrets, attempted in this order after `AT_GTFS_KEY`:

1. `AT_GTFS_KEY_SECONDARY`
2. `AT_GTFS_KEY_BACKUP_PRIMARY`
3. `AT_GTFS_KEY_BACKUP_SECONDARY`

GTFS requests advance to the next configured key after any unsuccessful upstream HTTP response or network failure. A successful HTTP response with unusable GTFS data also triggers fallback; empty `data` arrays are valid results. Realtime and train vehicle requests continue using only their own keys.

Store the two new backup values as encrypted Worker secrets from this directory with `npx wrangler secret put AT_GTFS_KEY_BACKUP_PRIMARY` and `npx wrangler secret put AT_GTFS_KEY_BACKUP_SECONDARY`, then deploy with `npx wrangler deploy`. Keep all key values out of this repository, client pages, and Wrangler `vars`.

For compatibility, the Worker also recognizes `AT_GTFS_BACKUP_KEY` and `AT_GTFS_SECONDARY_KEY` if backup values were saved under those earlier names.

The `index.html`, `live.html`, and `map.html` pages use this shared Worker. `planner.html` uses the local downloaded GTFS copy first and makes no GTFS API requests.

The `/vehicle-promotions` endpoint proxies AT Mobile's public `BikesOnBus` promotion feed; it requires no additional secret.

The `/serviceinfo/v1/vehicles/byTripId/{tripId}` endpoint proxies AT's assigned-vehicle list for a trip using `AT_TIMETABLE_KEY`. The departure board follows AT's site and counts three carriages per returned vehicle.

Set `apiBase` in `js/beta-api-config.js` to the Worker's HTTPS URL.
