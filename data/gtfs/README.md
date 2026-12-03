# Local GTFS timetable

`planner.html` reads its scheduled Auckland Transport data from `data/gtfs/static/` and does not query the GTFS worker API. The full 13-table source feed is included as `auckland-transport-gtfs-2026-11-12-to-2027-02-07.zip`; it is zipped because the uncompressed `stop_times.txt` exceeds GitHub's regular file-size limit.

The browser uses the compact compressed index and shape file in `static/`. To rebuild these assets from the source archive, extract the ZIP into this folder first, then run:

After replacing the source GTFS files, rebuild the compact browser assets with:

```powershell
python scripts/build_gtfs_assets.py
```

The current feed covers 12 November 2026 through 7 February 2027. The planner reports this date range when a selected journey date falls outside the local feed.
