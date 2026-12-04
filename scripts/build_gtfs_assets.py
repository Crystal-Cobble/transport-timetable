#!/usr/bin/env python3
"""Build the compact static GTFS assets used by planner.html."""

import base64
import csv
import gzip
import json
import shutil
import struct
from collections import defaultdict
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / "data" / "gtfs"
OUTPUT = SOURCE / "static"
TABLES = ("stops.txt", "routes.txt", "trips.txt", "calendar.txt", "calendar_dates.txt", "feed_info.txt")
MAGIC = b"ATGTFS1\0"
ROW = struct.Struct("<HHIIHH")


def rows(path):
    with path.open("r", encoding="utf-8-sig", newline="") as source:
        yield from csv.DictReader(source)


def gtfs_seconds(value, field, line_number):
    try:
        hour, minute, second = (int(part) for part in value.split(":"))
        if hour < 0 or not 0 <= minute < 60 or not 0 <= second < 60:
            raise ValueError
        return hour * 3600 + minute * 60 + second
    except (AttributeError, TypeError, ValueError) as error:
        raise ValueError(f"Invalid {field} on stop_times row {line_number}: {value!r}") from error


def copy_static_tables():
    for name in TABLES:
        shutil.copyfile(SOURCE / name, OUTPUT / name)


def build_stop_time_index():
    stop_ids = [row["stop_id"] for row in rows(SOURCE / "stops.txt")]
    trip_ids = [row["trip_id"] for row in rows(SOURCE / "trips.txt")]
    stop_indexes = {stop_id: index for index, stop_id in enumerate(stop_ids)}
    trip_indexes = {trip_id: index for index, trip_id in enumerate(trip_ids)}
    if len(stop_indexes) != len(stop_ids) or len(trip_indexes) != len(trip_ids):
        raise ValueError("The GTFS stops and trips tables must not contain duplicate IDs.")
    if max(len(stop_ids), len(trip_ids)) > 65535:
        raise ValueError("The static index supports up to 65,535 stops and trips.")

    row_count = 0
    headsign_values = {""}
    for line_number, row in enumerate(rows(SOURCE / "stop_times.txt"), start=2):
        if row["trip_id"] not in trip_indexes:
            raise ValueError(f"Unknown trip ID on stop_times row {line_number}: {row['trip_id']}")
        if row["stop_id"] not in stop_indexes:
            raise ValueError(f"Unknown stop ID on stop_times row {line_number}: {row['stop_id']}")
        headsign_values.add(row.get("stop_headsign", ""))
        row_count += 1
    headsigns = [""] + sorted(headsign for headsign in headsign_values if headsign)
    headsign_indexes = {headsign: index for index, headsign in enumerate(headsigns)}
    if len(headsigns) > 65535:
        raise ValueError("The static index supports up to 65,535 stop headsigns.")

    with (OUTPUT / "stop-times.bin.gz").open("wb") as target:
        with gzip.GzipFile(fileobj=target, mode="wb", compresslevel=9, mtime=0) as packed:
            packed.write(MAGIC)
            packed.write(struct.pack("<IIII", len(stop_ids), len(trip_ids), row_count, len(headsigns)))
            manifest = json.dumps(headsigns, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
            packed.write(struct.pack("<I", len(manifest)))
            packed.write(manifest)
            for line_number, row in enumerate(rows(SOURCE / "stop_times.txt"), start=2):
                sequence = int(row["stop_sequence"])
                if not 0 <= sequence <= 65535:
                    raise ValueError(f"Invalid stop sequence on stop_times row {line_number}: {sequence}")
                packed.write(ROW.pack(
                    trip_indexes[row["trip_id"]],
                    stop_indexes[row["stop_id"]],
                    gtfs_seconds(row["arrival_time"], "arrival_time", line_number),
                    gtfs_seconds(row["departure_time"], "departure_time", line_number),
                    sequence,
                    headsign_indexes[row.get("stop_headsign", "")],
                ))

    return len(stop_ids), len(trip_ids), row_count, headsigns


def build_shapes_asset():
    with (SOURCE / "shapes.txt").open("rb") as source, (OUTPUT / "shapes.txt.gz").open("wb") as target:
        with gzip.GzipFile(fileobj=target, mode="wb", compresslevel=9, mtime=0) as packed:
            shutil.copyfileobj(source, packed, length=1024 * 1024)


def build_local_file_bundle(manifest):
    """Build a classic script bundle so file:// webviews can read GTFS without fetch()."""
    path = OUTPUT / "local-bundle.js"
    with path.open("w", encoding="utf-8", newline="\n") as target:
        target.write("window.AT_LOCAL_GTFS_BUNDLE={\"manifest\":")
        target.write(json.dumps(manifest, ensure_ascii=False, separators=(",", ":")))
        target.write(",\"tables\":{")
        for index, name in enumerate(TABLES):
            if index:
                target.write(",")
            target.write(json.dumps(name) + ":")
            table = (OUTPUT / name).read_text(encoding="utf-8-sig")
            target.write(json.dumps(table, ensure_ascii=False, separators=(",", ":")))
        target.write("},\"assets\":{")
        for index, name in enumerate(("stop-times.bin.gz", "shapes.txt.gz")):
            if index:
                target.write(",")
            target.write(json.dumps(name) + ":\"")
            with (OUTPUT / name).open("rb") as source:
                while chunk := source.read(3 * 1024 * 1024):
                    target.write(base64.b64encode(chunk).decode("ascii"))
            target.write("\"")
        target.write("}};\n")
    print(f"Wrote local-file bundle ({path.stat().st_size:,} bytes).")


def build_local_stop_catalog():
    """Build a small script-loaded stop index for offline/file:// search."""
    fields = (
        "stop_id", "stop_code", "stop_name", "location_type",
        "parent_station", "platform_code", "stop_lat", "stop_lon",
    )
    stops = [{field: row.get(field, "") for field in fields} for row in rows(SOURCE / "stops.txt")]
    path = OUTPUT / "stops-catalog.js"
    write_js_globals(path, (("AT_LOCAL_GTFS_STOPS", stops),))
    print(f"Wrote local stop catalog ({len(stops)} stops, {path.stat().st_size:,} bytes).")


def write_js_globals(path, values):
    with path.open("w", encoding="utf-8", newline="\n") as target:
        for name, value in values:
            target.write(f"window.{name}=")
            json.dump(value, target, ensure_ascii=False, separators=(",", ":"))
            target.write(";\n")


def build_live_route_assets():
    """Refresh the live map's route labels, stop links, and polylines from this feed."""
    route_catalog = list(rows(SOURCE / "routes.txt"))
    route_for_trip = {}
    shapes_by_route = defaultdict(set)
    for trip in rows(SOURCE / "trips.txt"):
        route_id = trip.get("route_id", "")
        trip_id = trip.get("trip_id", "")
        shape_id = trip.get("shape_id", "")
        if route_id and trip_id:
            route_for_trip[trip_id] = route_id
        if route_id and shape_id:
            shapes_by_route[route_id].add(shape_id)

    stops_by_route = defaultdict(set)
    for stop_time in rows(SOURCE / "stop_times.txt"):
        route_id = route_for_trip.get(stop_time.get("trip_id", ""))
        stop_id = stop_time.get("stop_id", "")
        if route_id and stop_id:
            stops_by_route[route_id].add(stop_id)

    needed_shapes = set().union(*shapes_by_route.values()) if shapes_by_route else set()
    points_by_shape = defaultdict(list)
    with (SOURCE / "shapes.txt").open("r", encoding="utf-8-sig", newline="") as source:
        for point in csv.DictReader(source):
            shape_id = point.get("shape_id", "")
            if shape_id not in needed_shapes:
                continue
            points_by_shape[shape_id].append((
                int(point.get("shape_pt_sequence", 0)),
                float(point["shape_pt_lat"]),
                float(point["shape_pt_lon"]),
            ))
    shapes = {
        shape_id: [[lat, lon] for _, lat, lon in sorted(points)]
        for shape_id, points in points_by_shape.items()
        if len(points) > 1
    }
    route_shapes = {
        route_id: sorted(shape_id for shape_id in shape_ids if shape_id in shapes)
        for route_id, shape_ids in shapes_by_route.items()
    }
    route_stops = {route_id: sorted(stop_ids) for route_id, stop_ids in stops_by_route.items()}
    route_shapes_path = ROOT / "js" / "beta-route-shapes.js"
    payload = json.dumps({"ids": route_shapes, "shapes": shapes, "stops": route_stops},
                         ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    encoded = base64.b64encode(gzip.compress(payload, compresslevel=9, mtime=0)).decode("ascii")
    with route_shapes_path.open("w", encoding="utf-8", newline="\n") as target:
        target.write("/* Current-feed route shapes. The payload is inflated only when a map requests it. */\n")
        target.write("(function(){const encoded='")
        target.write(encoded)
        target.write("';window.AT_BETA_ROUTE_SHAPES_READY=(async()=>{if(typeof DecompressionStream==='undefined')throw new Error('This browser cannot unpack route shapes');const binary=atob(encoded),bytes=new Uint8Array(binary.length);for(let i=0;i<binary.length;i++)bytes[i]=binary.charCodeAt(i);const stream=new Response(bytes).body.pipeThrough(new DecompressionStream('gzip'));const data=JSON.parse(await new Response(stream).text());window.AT_BETA_ROUTE_SHAPE_IDS=data.ids;window.AT_BETA_ROUTE_SHAPES=data.shapes;window.AT_BETA_ROUTE_STOP_IDS=data.stops})();})();\n")
    route_catalog_path = OUTPUT / "routes-catalog.js"
    write_js_globals(route_catalog_path, (("AT_LOCAL_GTFS_ROUTE_CATALOG", route_catalog),))
    print(f"Wrote live route data ({len(route_catalog)} routes, {len(shapes)} shapes).")


def main():
    OUTPUT.mkdir(parents=True, exist_ok=True)
    copy_static_tables()
    stop_count, trip_count, row_count, headsigns = build_stop_time_index()
    build_shapes_asset()
    feed_info = next(rows(SOURCE / "feed_info.txt"))
    manifest = {
        "schemaVersion": 1,
        "feedPublisher": feed_info.get("feed_publisher_name", "Auckland Transport"),
        "feedVersion": feed_info.get("feed_version", ""),
        "feedStartDate": feed_info.get("feed_start_date", ""),
        "feedEndDate": feed_info.get("feed_end_date", ""),
        "stopCount": stop_count,
        "tripCount": trip_count,
        "stopTimeCount": row_count,
        "stopHeadsignCount": len(headsigns),
        "stopTimesFile": "stop-times.bin.gz",
        "shapesFile": "shapes.txt.gz",
    }
    (OUTPUT / "manifest.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    build_local_file_bundle(manifest)
    build_live_route_assets()
    build_local_stop_catalog()
    print(json.dumps(manifest, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
