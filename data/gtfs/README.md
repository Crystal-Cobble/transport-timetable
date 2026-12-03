# Local GTFS timetable

`planner.html` reads its scheduled Auckland Transport data from `data/gtfs/static/` and does not query the GTFS worker API. The committed static assets are generated from the full source feed in this folder.

The large uncompressed `stop_times.txt` and `shapes.txt` source files stay local; the browser uses the compact compressed index and shape file in `static/`.

After replacing the source GTFS files, rebuild the compact browser assets with:

```powershell
python scripts/build_gtfs_assets.py
```

The current feed covers 12 November 2026 through 7 February 2027. The planner reports this date range when a selected journey date falls outside the local feed.
