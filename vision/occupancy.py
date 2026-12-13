"""Decide which parking slots are occupied, given detected vehicle boxes."""
from shapely.geometry import Point, Polygon
from shapely.geometry import box as shapely_box


def build_polygons(raw_polygons, sx=1.0, sy=1.0):
    """Turn lists of (x, y) points into shapely polygons (optionally rescaled)."""
    polygons = []
    for points in raw_polygons:
        poly = Polygon([(x * sx, y * sy) for x, y in points])
        if not poly.is_valid:  # e.g. a self-crossing "bow-tie" drawn by accident
            poly = poly.buffer(0)
        polygons.append(poly)
    return polygons


def compute_occupancy(boxes, polygons, overlap=0.4):
    """Return a list of booleans, one per slot (True = occupied).

    A slot is occupied when, for any vehicle box (x1, y1, x2, y2):
      1. the centre of the box lies inside the slot  (same rule as the webcam script), or
      2. the box covers at least `overlap` (0..1) of the slot's area.
         Rule 2 catches cars whose centre falls just outside the drawn slot because of
         the camera angle. Pass overlap > 1 to disable it and use rule 1 only.
    """
    occupied = [False] * len(polygons)
    for x1, y1, x2, y2 in boxes:
        centre = Point((x1 + x2) / 2.0, (y1 + y2) / 2.0)
        car = shapely_box(x1, y1, x2, y2)
        for i, poly in enumerate(polygons):
            if occupied[i] or poly.is_empty:
                continue
            if poly.contains(centre):
                occupied[i] = True
            elif overlap <= 1.0 and poly.area > 0:
                if poly.intersection(car).area / poly.area >= overlap:
                    occupied[i] = True
    return occupied
