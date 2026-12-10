"""Extract daily CHIRPS precipitation for hydropower basin proxies in Earth Engine."""
import argparse
import json
import math
import os
from collections import defaultdict
from datetime import date, timedelta
from pathlib import Path

import ee
from google.oauth2.credentials import Credentials

BASINS = "WWF/HydroSHEDS/v1/Basins/hybas_12"
RAIN = "UCSB-CHG/CHIRPS/DAILY"
OUTLETS = {
    "upperKotmale": (80.658056, 6.946667),
    "victoria": (80.784722, 7.241389),
}


def extract(project, output):
    token = os.environ.get("GRIDWISE_EE_TOKEN")
    credentials = Credentials(token, quota_project_id=project) if token else "persistent"
    ee.Initialize(credentials=credentials, project=project)
    print("Connected to Earth Engine. Loading level-12 drainage polygons.", flush=True)
    # The rectangle contains the upstream headwaters and limits the routing graph.
    basins = ee.FeatureCollection(BASINS).filterBounds(ee.Geometry.Rectangle([79.5, 5.8, 82, 10]))
    graph = basins.map(lambda feature: ee.Feature(None, feature.toDictionary(["HYBAS_ID", "NEXT_DOWN"])))
    upstream = defaultdict(list)
    for feature in graph.getInfo()["features"]:
        properties = feature["properties"]
        upstream[properties["NEXT_DOWN"]].append(properties["HYBAS_ID"])

    catchments, metadata = [], {}
    for name, coordinates in OUTLETS.items():
        containing = basins.filterBounds(ee.Geometry.Point(list(coordinates))).aggregate_array("HYBAS_ID").getInfo()
        if len(containing) != 1:
            raise ValueError(f"Expected exactly one basin at {name}, got {containing}")
        visited, queue = set(), containing.copy()
        while queue:
            identifier = queue.pop()
            if identifier not in visited:
                visited.add(identifier)
                queue.extend(upstream[identifier])
        geometry = basins.filter(ee.Filter.inList("HYBAS_ID", sorted(visited))).geometry(30)
        catchments.append(ee.Feature(geometry, {"site": name}))
        metadata[name] = {"outlet": coordinates, "subbasinIds": sorted(visited),
                          "areaKm2": geometry.area(30).divide(1e6).getInfo()}

    if metadata["upperKotmale"]["subbasinIds"] == metadata["victoria"]["subbasinIds"]:
        raise ValueError("The selected geometry assigns both reservoirs to the same watershed")
    rain = ee.ImageCollection(RAIN)
    zones = ee.FeatureCollection(catchments)
    def daily(image):
        image = ee.Image(image).select("precipitation")
        area = ee.Image.pixelArea().updateMask(image.mask())
        weighted = image.multiply(area).rename("weighted").addBands(area.rename("area"))
        measurements = weighted.reduceRegions(
            collection=zones, reducer=ee.Reducer.sum(),
            crs=image.projection(), scale=image.projection().nominalScale(),
        )
        return measurements.map(lambda feature: ee.Feature(None, {
            "date": image.date().format("yyyy-MM-dd"), "site": feature.get("site"),
            "rainMm": ee.Number(feature.get("weighted")).divide(feature.get("area")),
        }))

    first, stop = date(2024, 5, 1), date(2025, 4, 1)
    expected_dates = {(first + timedelta(days=index)).isoformat() for index in range((stop - first).days)}
    rows = defaultdict(dict)
    while first < stop:
        end = min(first + timedelta(days=31), stop)
        batch = rain.filterDate(first.isoformat(), end.isoformat())
        records = ee.FeatureCollection(batch.toList(31).map(daily)).flatten().getInfo()["features"]
        for record in records:
            observation = record["properties"]
            day, site, value = observation["date"], observation["site"], observation["rainMm"]
            if site in rows[day] or not math.isfinite(value) or value < 0:
                raise ValueError(f"Invalid or duplicate Earth Engine rainfall for {site}, {day}")
            rows[day][site] = value
        print(f"Retrieved {first} to {end} (exclusive): {len(records)} basin-days", flush=True)
        first = end
    if rows.keys() != expected_dates or any(row.keys() != OUTLETS.keys() for row in rows.values()):
        raise ValueError("Rainfall extraction has incomplete daily or basin coverage")
    output.write_text(json.dumps({"rainfallAsset": RAIN, "basinAsset": BASINS,
                                  "catchments": metadata, "days": dict(sorted(rows.items()))},
                                 indent=2) + "\n", encoding="utf-8")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--project", default=os.environ.get("GRIDWISE_EE_PROJECT"), required=not os.environ.get("GRIDWISE_EE_PROJECT"))
    parser.add_argument("--output", type=Path, default=Path("data/research/catchment-rainfall.json"))
    args = parser.parse_args()
    extract(args.project, args.output)
