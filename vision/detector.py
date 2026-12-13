"""Persistent YOLO worker. Started and fed by the Node server (server.js).

Reads one JSON request per line on stdin:   {"id": 1, "image": "C:/.../frame.jpg"}
Writes one JSON reply per line on stdout:   {"type": "result", "id": 1, "slots": [...], ...}

The model is loaded once at start-up, so each picture only costs one inference.

Settings come from environment variables (all optional):
  MODEL_PATH  YOLO weights                      default: yolo11l.pt
  SLOTS_FILE  parking slots json                default: ../parking_slots.json
  CONF        detection confidence threshold    default: 0.25
  IMGSZ       inference image size              default: 960
  OVERLAP     slot-coverage rule, 0..1 (>1 = centre-point rule only)   default: 0.4
"""
import os
import sys

os.environ.setdefault("KMP_DUPLICATE_LIB_OK", "TRUE")  # same OpenMP workaround as the webcam script

import json
import time

# stdout is the protocol channel to Node. Anything a library prints must not end up
# there, so point sys.stdout at stderr and keep the real stdout for our own replies.
_PROTOCOL_OUT = sys.stdout
sys.stdout = sys.stderr


def send(obj):
    _PROTOCOL_OUT.write(json.dumps(obj) + "\n")
    _PROTOCOL_OUT.flush()


import cv2
import numpy as np
from ultralytics import YOLO

import occupancy
import slots_io

HERE = os.path.dirname(os.path.abspath(__file__))
MODEL_PATH = os.environ.get("MODEL_PATH", "yolo11l.pt")
SLOTS_FILE = os.environ.get("SLOTS_FILE", os.path.join(HERE, "..", "parking_slots.json"))
CONF = float(os.environ.get("CONF", "0.25"))
IMGSZ = int(os.environ.get("IMGSZ", "960"))
OVERLAP = float(os.environ.get("OVERLAP", "0.4"))
VEHICLE_CLASSES = [2, 3, 5, 7]  # car, motorcycle, bus, truck (COCO ids, same as the webcam script)

_poly_cache = {"key": None, "polygons": None}


def get_polygons(img_w, img_h):
    """Slots as shapely polygons, rescaled if the picture size differs from the one used for drawing."""
    loaded = slots_io.load_slots(SLOTS_FILE)
    if loaded is None:
        raise RuntimeError("no valid parking slots - run: python vision/draw_slots.py --help")
    width, height, raw_polygons, version = loaded

    key = (version, img_w, img_h)
    if _poly_cache["key"] != key:
        sx = sy = 1.0
        if width and height and (width, height) != (img_w, img_h):
            sx, sy = img_w / width, img_h / height
            print(
                f"note: slots were drawn on {width}x{height}, pictures are {img_w}x{img_h}; rescaling",
                file=sys.stderr,
            )
        _poly_cache["key"] = key
        _poly_cache["polygons"] = occupancy.build_polygons(raw_polygons, sx, sy)
    return _poly_cache["polygons"], version


def analyse(model, image_path):
    started = time.time()
    data = np.fromfile(image_path, dtype=np.uint8)  # works with non-ASCII Windows paths
    img = cv2.imdecode(data, cv2.IMREAD_COLOR)
    if img is None:
        raise RuntimeError("could not decode the picture (corrupt JPEG?)")
    h, w = img.shape[:2]
    polygons, version = get_polygons(w, h)

    result = model.predict(img, conf=CONF, imgsz=IMGSZ, classes=VEHICLE_CLASSES, verbose=False)[0]
    boxes = result.boxes.xyxy.cpu().numpy().tolist() if result.boxes is not None else []

    flags = occupancy.compute_occupancy(boxes, polygons, OVERLAP)
    return {
        "layoutVersion": version,
        "image": {"width": w, "height": h},
        "cars": len(boxes),
        "slots": [{"id": i + 1, "occupied": bool(f)} for i, f in enumerate(flags)],
        "ms": int((time.time() - started) * 1000),
    }


def main():
    print(f"loading {MODEL_PATH} ...", file=sys.stderr)
    model = YOLO(MODEL_PATH)
    model.predict(np.zeros((IMGSZ, IMGSZ, 3), np.uint8), imgsz=IMGSZ, verbose=False)  # warm-up
    send({"type": "ready"})

    for line in sys.stdin:  # ends when Node exits
        line = line.strip()
        if not line:
            continue
        job_id = None
        try:
            req = json.loads(line)
            job_id = req.get("id")
            out = analyse(model, req["image"])
            out.update(type="result", id=job_id)
            send(out)
        except Exception as e:  # keep the worker alive whatever happens to one picture
            send({"type": "error", "id": job_id, "message": f"{type(e).__name__}: {e}"})


if __name__ == "__main__":
    main()
