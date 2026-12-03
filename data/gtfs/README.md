# Local GTFS timetable

`planner.html` reads its scheduled Auckland Transport data from `data/gtfs/static/` and does not query the GTFS worker API. When opened from `file://`, it loads `static/local-bundle.js` through a script tag so mobile webviews can use the local timetable without `fetch()` or a web server. The bundle is loaded on demand only in file mode. Keep the project folders together when copying the planner into a mobile app.

The full 13-table source feed is included as `auckland-transport-gtfs-2026-11-12-to-2027-02-07.zip`; it is zipped because the uncompressed `stop_times.txt` exceeds GitHub's regular file-size limit.

For hosted pages, the planner uses the compact index and shape file in `static/`. To rebuild the compact assets and the file-mode bundle after replacing the source GTFS files, extract the source ZIP into this folder and run:

```powershell
python scripts/build_gtfs_assets.py
```

The current feed covers 12 November 2026 through 7 February 2027. The planner reports this date range when a selected journey date falls outside the local feed.
