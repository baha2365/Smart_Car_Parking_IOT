"""Reading/writing parking_slots.json (shared by draw_slots.py and detector.py).

File format (new):
    {"width": 800, "height": 600, "slots": [[[x, y], [x, y], ...], ...]}
The old format from the webcam script - a plain list of polygons - is still read.
"""
import hashlib
import json
import os
import tempfile


def load_slots(path):
    """Return (width, height, polygons, version) or None if missing/invalid.

    `version` is a short hash of the file contents; the Node server computes the
    same hash so both sides know when the layout changed.
    """
    try:
        with open(path, "rb") as f:
            raw = f.read()
    except OSError:
        return None
    try:
        data = json.loads(raw.decode("utf-8"))
        if isinstance(data, list):
            width = height = None
            polygons = data
        else:
            width = data.get("width")
            height = data.get("height")
            polygons = data["slots"]
        polygons = [[(float(x), float(y)) for x, y in poly] for poly in polygons]
    except (ValueError, KeyError, TypeError):
        return None
    if not polygons or any(len(p) < 3 for p in polygons):
        return None
    version = hashlib.sha1(raw).hexdigest()[:12]
    return width, height, polygons, version


def save_slots(path, width, height, polygons):
    """Atomically write the slots file."""
    data = {
        "width": int(width),
        "height": int(height),
        "slots": [[[int(x), int(y)] for x, y in poly] for poly in polygons],
    }
    directory = os.path.dirname(os.path.abspath(path))
    fd, tmp = tempfile.mkstemp(dir=directory, suffix=".tmp")
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        json.dump(data, f)
    os.replace(tmp, path)
