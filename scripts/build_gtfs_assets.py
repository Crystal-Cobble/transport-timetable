#!/usr/bin/env python3
"""Build the compact static GTFS assets used by planner.html."""

import base64
import csv
import gzip
import json
import shutil
import struct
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
    print(json.dumps(manifest, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
