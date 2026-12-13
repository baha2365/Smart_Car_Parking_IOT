"""Draw the parking slots on a picture from the ESP32-CAM and save them.

Examples
  python vision/draw_slots.py                                        # newest ESP32-CAM picture (server must be running)
  python vision/draw_slots.py --esp http://192.168.1.60/capture     # ask the ESP32-CAM directly
  python vision/draw_slots.py --image parking.jpg                    # use a picture file
  python vision/draw_slots.py --camera 0                             # laptop webcam (testing only)

By default the picture comes from the running server (npm start): it is the last picture the
ESP32-CAM uploaded, i.e. exactly what YOLO looks at. Start the server and the camera first.

Add --new to start from an empty layout instead of editing the existing one.

Keys
  Left click   add a corner point
  ENTER        finish the current slot (needs 3+ points)
  BACKSPACE    undo last point  (or delete the last slot if no points are pending)
  C            clear everything
  S or ESC     save and quit
  Q            quit WITHOUT saving

Slot numbers shown here are the numbers shown on the web page.
"""
import argparse
import os
import sys
import urllib.error
import urllib.request

import cv2
import numpy as np

import slots_io

HERE = os.path.dirname(os.path.abspath(__file__))
DEFAULT_OUT = os.path.join(HERE, "..", "parking_slots.json")
WINDOW = "Draw Parking Slots"


def grab_from_esp(url):
    with urllib.request.urlopen(url, timeout=15) as resp:
        data = np.frombuffer(resp.read(), np.uint8)
    return cv2.imdecode(data, cv2.IMREAD_COLOR)


def grab_from_server(base):
    url = base.rstrip("/") + "/api/latest.jpg"
    print(f"Getting the newest ESP32-CAM picture from {url}")
    try:
        with urllib.request.urlopen(url, timeout=15) as resp:
            age = resp.headers.get("X-Picture-Age-Seconds")
            data = np.frombuffer(resp.read(), np.uint8)
    except urllib.error.HTTPError as e:
        raise RuntimeError(f"{e.read().decode('utf-8', 'replace')} (HTTP {e.code})") from None
    except urllib.error.URLError as e:
        raise RuntimeError(
            f"server not reachable at {base} ({e.reason}). Start it with 'npm start' first."
        ) from None
    if age is not None:
        print(f"Picture is {age} s old.")
    return cv2.imdecode(data, cv2.IMREAD_COLOR)


def grab_from_camera(index):
    cap = cv2.VideoCapture(index)
    frame = None
    for _ in range(10):  # let auto-exposure settle
        ok, f = cap.read()
        if ok:
            frame = f
    cap.release()
    return frame


def get_frame(args):
    if args.image:
        return cv2.imdecode(np.fromfile(args.image, np.uint8), cv2.IMREAD_COLOR)
    if args.esp:
        return grab_from_esp(args.esp)
    if args.camera is not None:
        print("Using the LAPTOP webcam (testing only) - these slots will not match the ESP32-CAM.")
        return grab_from_camera(args.camera)
    return grab_from_server(args.server)


def centroid(poly):
    pts = np.array(poly, dtype=np.float64)
    return int(pts[:, 0].mean()), int(pts[:, 1].mean())


def put_label(img, text, org, scale=0.7, color=(255, 255, 255)):
    cv2.putText(img, text, org, cv2.FONT_HERSHEY_SIMPLEX, scale, (0, 0, 0), 4, cv2.LINE_AA)
    cv2.putText(img, text, org, cv2.FONT_HERSHEY_SIMPLEX, scale, color, 2, cv2.LINE_AA)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    src = ap.add_mutually_exclusive_group()
    src.add_argument("--esp", help="ESP32-CAM capture URL, e.g. http://192.168.1.60/capture")
    src.add_argument("--image", help="path to a picture file")
    src.add_argument("--camera", type=int, help="laptop webcam index, e.g. 0 (testing only)")
    ap.add_argument("--server", default="http://localhost:3000",
                    help="Smart Parking server to take the newest ESP32-CAM picture from (default %(default)s)")
    ap.add_argument("--out", default=DEFAULT_OUT, help="where to save parking_slots.json")
    ap.add_argument("--new", action="store_true", help="start with no slots instead of editing the saved ones")
    args = ap.parse_args()

    try:
        frame = get_frame(args)
    except Exception as e:
        print(f"Could not get a picture: {e}")
        return 1
    if frame is None:
        print("Could not get a picture (empty frame).")
        return 1
    h, w = frame.shape[:2]

    polygons = []
    if not args.new:
        loaded = slots_io.load_slots(args.out)
        if loaded:
            old_w, old_h, old_polys, _ = loaded
            if old_w and old_h and (old_w, old_h) != (w, h):
                print(f"Existing slots were drawn on {old_w}x{old_h}, this picture is {w}x{h}: starting empty.")
            elif not (old_w and old_h):
                print("Existing slots have no picture size recorded (old format): starting empty.")
            else:
                polygons = [[(int(x), int(y)) for x, y in p] for p in old_polys]
                print(f"Loaded {len(polygons)} existing slots (use --new to start over).")

    points = []

    def on_mouse(event, x, y, flags, param):
        if event == cv2.EVENT_LBUTTONDOWN:
            points.append((x, y))

    cv2.namedWindow(WINDOW)
    cv2.setMouseCallback(WINDOW, on_mouse)
    print(__doc__.split("Keys")[1].split("Slot numbers")[0])

    save = False
    while True:
        view = frame.copy()
        overlay = view.copy()
        for poly in polygons:
            cv2.fillPoly(overlay, [np.array(poly, np.int32)], (0, 200, 0))
        view = cv2.addWeighted(overlay, 0.25, view, 0.75, 0)

        for i, poly in enumerate(polygons):
            cv2.polylines(view, [np.array(poly, np.int32)], True, (0, 255, 0), 2)
            cx, cy = centroid(poly)
            put_label(view, str(i + 1), (cx - 8, cy + 8))

        for p in points:
            cv2.circle(view, p, 5, (0, 0, 255), -1)
        if len(points) > 1:
            cv2.polylines(view, [np.array(points, np.int32)], False, (255, 120, 0), 2)

        cv2.rectangle(view, (0, 0), (w, 26), (0, 0, 0), -1)
        cv2.putText(
            view,
            "click=point  ENTER=finish slot  BACKSPACE=undo  C=clear  S/ESC=save  Q=quit",
            (8, 18),
            cv2.FONT_HERSHEY_SIMPLEX,
            0.5,
            (255, 255, 255),
            1,
            cv2.LINE_AA,
        )
        put_label(view, f"slots: {len(polygons)}", (8, h - 12), 0.6)

        cv2.imshow(WINDOW, view)
        key = cv2.waitKey(20) & 0xFF

        if cv2.getWindowProperty(WINDOW, cv2.WND_PROP_VISIBLE) < 1:
            break  # window closed with the X button: do not save
        if key == 13:  # ENTER
            if len(points) >= 3:
                polygons.append(points.copy())
                points.clear()
            else:
                print("A slot needs at least 3 points.")
        elif key == 8:  # BACKSPACE
            if points:
                points.pop()
            elif polygons:
                polygons.pop()
        elif key in (ord("c"), ord("C")):
            points.clear()
            polygons.clear()
        elif key in (ord("s"), ord("S"), 27):
            if len(points) >= 3:
                polygons.append(points.copy())
            save = True
            break
        elif key in (ord("q"), ord("Q")):
            break

    cv2.destroyAllWindows()

    if not save:
        print("Quit without saving.")
        return 0
    if not polygons:
        print("No slots drawn - nothing saved.")
        return 0
    slots_io.save_slots(args.out, w, h, polygons)
    print(f"Saved {len(polygons)} slots ({w}x{h}) to {os.path.abspath(args.out)}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
