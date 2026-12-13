/*
  Smart Parking - WI-FI BRIDGE  (ESP32 DevKit V1)

  What this board does:
    1. Joins the same Wi-Fi as the laptop and the ESP32-CAM.
    2. Every 2 seconds asks the laptop server  GET /api/status
       (the same address the web page uses), and reads "free" and "total".
    3. Sends one short line to the Arduino Uno over a single wire (TX2 = GPIO17):
          11,20      -> 11 free lots out of 20
          -          -> server is running but has no fresh result yet
       If the ESP32 cannot reach the server, it sends nothing and the Uno shows "--:--".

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

// The laptop running "npm start": same IP as the camera's UPLOAD_URL, but /api/status
const char* STATUS_URL    = "http://172.20.10.2:3000/api/status";

const uint32_t POLL_MS = 2000;   // ask the server every 2 s
// ======================================================

const int PIN_TO_UNO_TX = 17;    // "TX2" on the board  -> Uno D0 (RX)
const int PIN_UNUSED_RX = 16;    // "RX2" - leave it unconnected (the Uno's 5 V must never reach the ESP32)
const int PIN_LED       = 2;     // blue LED on the board: blinking = no Wi-Fi, on = server OK

HardwareSerial& uno = Serial2;

String lastLine = "";            // what we last told the Uno (re-sent every second)
uint32_t nextPollAt = 0, nextResendAt = 0;

void connectWiFi() {
  Serial.printf("Connecting to Wi-Fi \"%s\" ", WIFI_SSID);
  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  uint32_t started = millis();
  while (WiFi.status() != WL_CONNECTED) {
    digitalWrite(PIN_LED, !digitalRead(PIN_LED));
    delay(250);
    Serial.print(".");
    if (millis() - started > 30000) {
      Serial.println("\nWi-Fi failed, restarting...");
      ESP.restart();
    }
  }
  Serial.printf("\nConnected, my IP is %s\n", WiFi.localIP().toString().c_str());
}

// Finds  "key":123  in the JSON text and returns 123 (or -1 if it is not there)
int jsonNumber(const String& body, const char* key) {
  String needle = String("\"") + key + "\":";
  int at = body.indexOf(needle);
  if (at < 0) return -1;
  return body.substring(at + needle.length()).toInt();
}

// Returns the line for the Uno, or "" if the server could not be reached.
String askServer() {
  HTTPClient http;
  http.setTimeout(3000);
  if (!http.begin(STATUS_URL)) return "";
  int code = http.GET();
  String body = (code == 200) ? http.getString() : "";
  http.end();

  if (code != 200) {
    Serial.printf("Server not reachable (HTTP %d) - check STATUS_URL and that npm start is running\n", code);
    return "";
  }
  // /api/status looks like: {"status":"live",...,"summary":{"total":20,"occupied":9,"free":11}}
  if (body.indexOf("\"status\":\"live\"") < 0) return "-";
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
    lastLine = "";
    connectWiFi();
  }

  if ((int32_t)(millis() - nextPollAt) >= 0) {
    nextPollAt = millis() + POLL_MS;
    String line = askServer();
    if (line != lastLine) Serial.printf("Display: %s\n", line.length() ? line.c_str() : "(server unreachable)");
    lastLine = line;
    digitalWrite(PIN_LED, line.length() ? HIGH : LOW);
  }

  // Re-send every second so the Uno knows the link is alive.
  if (lastLine.length() && (int32_t)(millis() - nextResendAt) >= 0) {
    nextResendAt = millis() + 1000;
    uno.print(lastLine);
    uno.print('\n');
  }
  delay(5);
}
