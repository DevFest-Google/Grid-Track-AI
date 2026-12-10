"""Retrieve public CHIRPS daily means for the GridWise hydropower basin proxies."""
import argparse
import json
import math
from collections import defaultdict
from datetime import date, datetime, timedelta
from pathlib import Path
from time import sleep
from urllib.parse import urlencode
from urllib.request import urlopen

import shapefile
from shapely.geometry import Point, mapping, shape
from shapely.ops import unary_union

WATERSHEDS = "https://data.hydrosheds.org/file/hydrobasins/standard/hybas_as_lev12_v1c.zip"
SERVICE = "https://climateserv2.servirglobal.net/api/"
OUTLETS = {
    "upperKotmale": (80.658056, 6.946667),
    "victoria": (80.784722, 7.241389),
}
SIMPLIFY_DEGREES = 0.008


def catchments(path):
    upstream, polygons = defaultdict(list), {}
    with shapefile.Reader(str(path)) as reader:
        for record in reader.iterShapeRecords(fields=["HYBAS_ID", "NEXT_DOWN"], bbox=[79.5, 5.8, 82, 10]):
            key, downstream = record.record
            polygons[key] = shape(record.shape.__geo_interface__)
            upstream[downstream].append(key)

    areas, metadata = {}, {}
    for name, coordinates in OUTLETS.items():
        point = Point(coordinates)
        queue = [key for key, polygon in polygons.items() if polygon.covers(point)]
        if len(queue) != 1:
            raise ValueError(f"Expected one outlet basin for {name}, found {queue}")
        visited = set()
        while queue:
            key = queue.pop()
            if key not in visited:
                visited.add(key)
                queue.extend(upstream[key])
        polygon = unary_union([polygons[key] for key in visited])
        areas[name] = polygon
        metadata[name] = {"outlet": coordinates, "subbasinIds": sorted(visited),
                          "areaKm2": polygon.area * 111.2 ** 2 * math.cos(math.radians(polygon.centroid.y))}
    if metadata["upperKotmale"]["subbasinIds"] == metadata["victoria"]["subbasinIds"]:
        raise ValueError("Use level-12 polygons to distinguish the two upstream basin proxies")
    return areas, metadata


def request(endpoint, params):
    with urlopen(SERVICE + endpoint + "/?" + urlencode(params), timeout=25) as response:
        return json.load(response)


def polygon_average(zones, first, last):
    identifiers = {}
    for name, zone in zones.items():
        outline = zone.simplify(SIMPLIFY_DEGREES, preserve_topology=True)
        if abs(outline.area / zone.area - 1) > .01:
            raise ValueError(f"Simplification changed the area of {name} by more than 1%")
        identifiers[name] = request("submitDataRequest", {
            "datatype": 0, "begintime": first.strftime("%m/%d/%Y"), "endtime": last.strftime("%m/%d/%Y"),
            "intervaltype": 0, "operationtype": 5, "dateType_Category": "default",
            "isZip_CurrentDataType": "false", "geometry": json.dumps(mapping(outline), separators=(",", ":")),
        })[0]

    rows = defaultdict(dict)
    for name, identifier in identifiers.items():
        for _ in range(40):
            progress = int(request("getDataRequestProgress", {"id": identifier})[0])
            if progress == 100:
                break
            if progress < 0:
                raise ValueError(f"ClimateSERV rejected the request for {name}")
            sleep(3)
        else:
            raise TimeoutError(f"ClimateSERV did not finish {name}")

        records = request("getDataFromRequest", {"id": identifier})["data"]
        for record in records:
            stamp = datetime.strptime(record["date"], "%m/%d/%Y").date().isoformat()
            value = float(record["value"]["avg"])
            if math.isfinite(value) and value >= 0:
                if name in rows[stamp]:
                    raise ValueError(f"Duplicate rainfall at {name} on {stamp}")
                rows[stamp][name] = value
        print(f"Retrieved {len(records)} records for {name}", flush=True)

    expected = {(first + timedelta(days=i)).isoformat() for i in range((last - first).days + 1)}
    if rows.keys() != expected or any(row.keys() != zones.keys() for row in rows.values()):
        raise ValueError("ClimateSERV returned incomplete date or watershed coverage")
    return dict(sorted(rows.items()))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--basins", required=True, type=Path, help="Asia level-12 HydroBASINS ZIP")
    parser.add_argument("--output", default=Path("data/research/chirps-climateserv.json"), type=Path)
    args = parser.parse_args()
    zones, metadata = catchments(args.basins)
    rows = polygon_average(zones, date(2024, 5, 1), date(2025, 3, 31))
    payload = {"source": f"NASA SERVIR ClimateSERV CHIRPS v2 polygon means with {SIMPLIFY_DEGREES}-degree outline simplification",
               "rainfallSource": SERVICE, "basinSource": WATERSHEDS, "catchments": metadata, "days": rows}
    args.output.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
