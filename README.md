# Smart Parking

ESP32-CAM takes a picture every 10 s and sends it over Wi-Fi to the laptop. A Python YOLO worker
checks which of your hand-drawn parking slots contain a vehicle, and a web page shows the result as
a cinema-style seat map (green = free, red = occupied), laid out exactly as you drew the slots.

```
ESP32-CAM --(POST JPEG every 10 s)--> Node server --(stdin/stdout)--> Python YOLO worker
                                           |                                  |
                                    deletes the picture   <-------- free/occupied per slot
                                           |
                       Browser  <--  /api/status + /api/layout + /api/parkings
                                           |
                                 PostgreSQL (parkings, lots, occupancy history)
```

Only the newest picture is ever kept. Each picture is deleted as soon as it has been analysed, a
newer picture replaces one that is still waiting, and the `frames/` folder is emptied at start-up.

## Folder layout

| Path | What it is |
|---|---|
| `server.js`, `vision-worker.js` | Node backend (receives pictures, runs the Python worker, serves the API and page) |
| `db.js`, `database/schema.sql` | PostgreSQL storage: parkings, lots, occupancy history (see `DATABASE.md`) |
| `.env.example` | Copy to `.env` and put your PostgreSQL password |
| `vision/detector.py` | YOLO worker (model loaded once, started by Node) |
| `vision/draw_slots.py` | Draw/edit parking slots on a camera picture |
| `public/index.html`, `map.js`, `map.css` | Start page: OpenStreetMap map of Almaty (Leaflet) with the parking marker |
| `public/parking.html`, `app.js`, `style.css` | Parking view: the seat-style map of the spaces |
| `esp32_cam_parking/` | Arduino sketch for the ESP32-CAM |
| `parking_slots.json` | Created by `draw_slots.py` |

## Setup

**1. Laptop: install dependencies** (Python packages are the ones you already use)

```bash
pip install -r vision/requirements.txt
npm install
```

Put your `yolo11l.pt` in the `vision/` folder (or leave it out and Ultralytics downloads it).
Run the next steps from the same terminal/venv where Python can import `ultralytics`.

**2. Flash the ESP32-CAM**

Open `esp32_cam_parking/esp32_cam_parking.ino` in the Arduino IDE, set `WIFI_SSID`, `WIFI_PASSWORD`
and `UPLOAD_URL` (use your laptop's Wi-Fi IP, e.g. `http://192.168.1.50:3000/upload`), pick the board
*AI Thinker ESP32-CAM*, upload. The Serial Monitor (115200) prints the camera's IP address.
The sketch assumes the AI-Thinker pin layout; if your board differs, change the pin defines.

**3. Mount the camera, then draw the slots on its picture**

Slots must be drawn on a picture from the ESP32-CAM in its final position (the old
`parking_slots.json` from the laptop webcam will not match).

```bash
python vision/draw_slots.py --esp http://<camera-ip>/capture
```

Click the corners of each slot, ENTER to finish a slot, S to save. Slot numbers shown there are the
numbers on the web page. Re-run it any time to add or fix slots (`--new` starts from scratch). The
server notices the change by itself - no restart needed.

**4. Set up the PostgreSQL database** (one time): follow `DATABASE.md`.

**5. Start the server**

```bash
npm start
```

It prints the page address and the upload URL. Open `http://localhost:3000`: you see the Almaty map
first; click the parking marker, then **Open parking** to see the spaces. The map needs internet
(Leaflet and the map pictures load from the web); the parking view and the ESP32 APIs do not. People on the same Wi-Fi
use `http://<laptop-ip>:3000`. If other devices cannot connect (or the camera cannot upload), allow
Node.js / port 3000 through the Windows firewall.

## Settings (environment variables, all optional)

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | 3000 | Web server port |
| `UPLOAD_TOKEN` | *(none)* | If set, the camera must send the same value (`UPLOAD_TOKEN` in the sketch) |
| `STALE_AFTER_SECONDS` | 35 | After this long without a new analysis the page greys out instead of showing old data |
| `PYTHON` | `python` (Windows) / `python3` | Python executable used for the worker |
| `MODEL_PATH` | `yolo11l.pt` | YOLO weights |
| `CONF` | 0.25 | Detection confidence threshold |
| `IMGSZ` | 960 | YOLO inference size (smaller = faster, e.g. 640) |
| `OVERLAP` | 0.4 | A slot also counts as occupied if a vehicle box covers this share of it. Set `2` to use only the "vehicle centre inside slot" rule of the webcam script |

Example (PowerShell): `$env:UPLOAD_TOKEN="mysecret"; $env:IMGSZ="640"; npm start`

## Troubleshooting

- **Page is grey with "Waiting for the first picture"**: the camera has not uploaded yet, or the
  worker is still loading the model (first start takes a while). Watch the server console.
- **Page greys out with "camera has stopped sending pictures"**: no new analysis for 35 s. Check the
  camera's power/Wi-Fi and the server console for `Detection failed` lines.
- **Slots look shifted / wrong cars counted**: re-draw the slots on a fresh `/capture` picture. If the
  camera moved even a little, the drawn slots no longer line up.
- **Camera upload returns HTTP 401**: `UPLOAD_TOKEN` differs between server and sketch.
- **Need to see what YOLO sees**: not saved on purpose (pictures are deleted). For tuning, open
  `http://<camera-ip>/capture` and compare with your slots.
