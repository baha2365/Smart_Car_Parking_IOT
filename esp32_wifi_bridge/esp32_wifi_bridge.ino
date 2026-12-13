/*
  Smart Parking - WI-FI BRIDGE  (ESP32 DevKit V1)

  What this board does:
    1. Joins the same Wi-Fi as the laptop and the ESP32-CAM.
    2. Every 2 seconds asks the laptop server  GET /api/status
       (the same address the web page uses), and reads "free" and "total".
       "total" is the number of slots you drew with draw_slots.py.
    3. Sends one short line to the Arduino Uno over a single wire (TX2 = GPIO17), every second:
          4,5   -> 4 free lots out of 5         (Uno shows 04.05)
          -     -> server reached, but no fresh camera result yet   (Uno shows --.--)
          ?     -> the laptop server cannot be reached               (Uno shows Err)

  Finding the laptop: it first tries SERVER_URL below. If that does not answer
  (for example the hotspot gave the laptop a new IP), it searches the whole Wi-Fi
  network for the Smart Parking server on port 3000 by itself.

  Why it does not touch the camera: the ESP32-CAM has its own Wi-Fi and uploads its
  photos straight to the laptop (esp32_cam_parking.ino). See WIRING.md.

  Arduino IDE: Board = "DOIT ESP32 DEVKIT V1" (or "ESP32 Dev Module"), Serial Monitor 115200.
  No extra libraries needed.
*/

#include <WiFi.h>
#include <HTTPClient.h>

// ===================== EDIT THESE =====================
// Same Wi-Fi as in esp32_cam_parking.ino
const char* WIFI_SSID     = "iPhone_bax";
const char* WIFI_PASSWORD = "baha8702ggg";

// First guess for the laptop running "npm start" (same IP as the camera's UPLOAD_URL).
// If it is wrong, the ESP32 searches the network itself, so this is not critical.
const char* SERVER_URL    = "http://172.20.10.2:3000";
const uint16_t SERVER_PORT = 3000;

const uint32_t POLL_MS = 2000;   // ask the server every 2 s
// ======================================================

const int PIN_TO_UNO_TX = 17;    // "TX2" on the board  -> Uno D0 (RX)
const int PIN_UNUSED_RX = 16;    // "RX2" - leave it unconnected (the Uno's 5 V must never reach the ESP32)
const int PIN_LED       = 2;     // blue LED: blinking = joining Wi-Fi / searching, steady = numbers OK

HardwareSerial& uno = Serial2;

String serverBase = SERVER_URL;  // where we currently think the server is
String lastLine = "";            // what we last told the Uno (re-sent every second)
uint32_t nextPollAt = 0, nextResendAt = 0;
uint8_t failsInARow = 0;

void sendToUno(const String& line) {
  uno.print(line);
  uno.print('\n');
}

// Keeps the Uno informed while we are busy (joining Wi-Fi, searching)
void tellUnoEverySecond(const char* line) {
  static uint32_t last = 0;
  if (millis() - last >= 1000) {
    last = millis();
    sendToUno(line);
    digitalWrite(PIN_LED, !digitalRead(PIN_LED));
  }
}

void connectWiFi() {
  Serial.printf("Connecting to Wi-Fi \"%s\" ", WIFI_SSID);
  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  uint32_t started = millis();
  while (WiFi.status() != WL_CONNECTED) {
    tellUnoEverySecond("?");
    delay(250);
    Serial.print(".");
    if (millis() - started > 30000) {
      Serial.println("\nWi-Fi failed, restarting... (2.4 GHz only: on iPhone turn on 'Maximize Compatibility')");
      ESP.restart();
    }
  }
  Serial.printf("\nConnected, my IP is %s\n", WiFi.localIP().toString().c_str());
}

// GET <base>/api/status. Returns the JSON text, or "" if no Smart Parking server answered.
String fetchStatus(const String& base, uint16_t timeoutMs, int* httpCode) {
  HTTPClient http;
  http.setConnectTimeout(timeoutMs);
  http.setTimeout(timeoutMs);
  if (!http.begin(base + "/api/status")) { *httpCode = -1; return ""; }
  *httpCode = http.GET();
  String body = (*httpCode == 200) ? http.getString() : "";
  http.end();
  if (body.indexOf("\"status\":") < 0) return "";   // something else answered
  return body;
}

// Tries every address of our Wi-Fi network on SERVER_PORT. Returns true when found.
bool searchForServer() {
  IPAddress me = WiFi.localIP(), mask = WiFi.subnetMask();
  uint32_t ip  = ((uint32_t)me[0] << 24)   | ((uint32_t)me[1] << 16)   | ((uint32_t)me[2] << 8)   | me[3];
  uint32_t msk = ((uint32_t)mask[0] << 24) | ((uint32_t)mask[1] << 16) | ((uint32_t)mask[2] << 8) | mask[3];
  if ((~msk) > 255) msk = 0xFFFFFF00;               // huge network: search only our /24
  uint32_t first = (ip & msk) + 1, last = (ip | ~msk) - 1;

  Serial.printf("Searching the network for the server on port %u (%u addresses)...\n",
                SERVER_PORT, (unsigned)(last - first + 1));
  for (uint32_t a = first; a <= last; a++) {
    if (a == ip) continue;
    tellUnoEverySecond("?");
    String base = "http://" + IPAddress(a >> 24, (a >> 16) & 255, (a >> 8) & 255, a & 255).toString()
                  + ":" + String(SERVER_PORT);
    int code;
    if (fetchStatus(base, 300, &code).length()) {
      serverBase = base;
      Serial.printf("Found the Smart Parking server at %s\n", base.c_str());
      return true;
    }
    if (WiFi.status() != WL_CONNECTED) return false;
  }
  Serial.println("Server not found. Is 'npm start' running? Is port 3000 allowed in the Windows firewall?");
  return false;
}

// Finds  "key":123  in the JSON text and returns 123 (or -1 if it is not there)
int jsonNumber(const String& body, const char* key) {
  String needle = String("\"") + key + "\":";
  int at = body.indexOf(needle);
  if (at < 0) return -1;
  return body.substring(at + needle.length()).toInt();
}

// Returns the line for the Uno: "4,5", "-" or "?"
String askServer() {
  int code;
  String body = fetchStatus(serverBase, 3000, &code);
  if (!body.length()) {
    Serial.printf("No Smart Parking server at %s (HTTP %d)\n", serverBase.c_str(), code);
    if (++failsInARow >= 2) {        // two misses in a row: the laptop's IP probably changed
      failsInARow = 0;
      if (searchForServer()) return askServer();
    }
    return "?";
  }
  failsInARow = 0;
  // /api/status looks like: {"status":"live",...,"summary":{"total":5,"occupied":1,"free":4}}
  if (body.indexOf("\"status\":\"live\"") < 0) {
    int at = body.indexOf("\"status\":\"");
    String why = at >= 0 ? body.substring(at + 10, body.indexOf('"', at + 10)) : "?";
    static String lastWhy = "";
    if (why != lastWhy) {
      Serial.printf("Server reached, status \"%s\": ", why.c_str());
      if (why == "no-layout")    Serial.println("no slots drawn yet (run draw_slots.py)");
      else if (why == "waiting") Serial.println("waiting for the first YOLO result with the current slots");
      else if (why == "stale")   Serial.println("no new camera picture for 35 s (is the ESP32-CAM on?)");
      else                       Serial.println();
      lastWhy = why;
    }
    return "-";
  }
  int freeLots  = jsonNumber(body, "free");
  int totalLots = jsonNumber(body, "total");
  if (freeLots < 0 || totalLots <= 0) return "-";
  return String(freeLots) + "," + String(totalLots);
}

void setup() {
  Serial.begin(115200);
  uno.begin(9600, SERIAL_8N1, PIN_UNUSED_RX, PIN_TO_UNO_TX);
  pinMode(PIN_LED, OUTPUT);
  delay(300);
  Serial.println("\nSmart Parking Wi-Fi bridge");
  connectWiFi();
}

void loop() {
  if (WiFi.status() != WL_CONNECTED) {
    Serial.println("Wi-Fi lost, reconnecting...");
    connectWiFi();
  }

  if ((int32_t)(millis() - nextPollAt) >= 0) {
    String line = askServer();
    nextPollAt = millis() + POLL_MS;
    if (line != lastLine) Serial.printf("Sending to Uno: %s\n", line.c_str());
    lastLine = line;
    digitalWrite(PIN_LED, line.indexOf(',') > 0 ? HIGH : LOW);
    nextResendAt = 0;                 // send it right away
  }

  // Re-send every second so the Uno knows the link is alive.
  if ((int32_t)(millis() - nextResendAt) >= 0) {
    nextResendAt = millis() + 1000;
    sendToUno(lastLine.length() ? lastLine : String("?"));
  }
  delay(5);
}
