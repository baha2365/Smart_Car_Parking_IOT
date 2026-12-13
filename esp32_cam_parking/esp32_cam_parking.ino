/*
  Smart Parking - ESP32-CAM firmware (AI-Thinker board)

  Every CAPTURE_INTERVAL_MS (10 s) it:
    1. takes a fresh JPEG picture
    2. POSTs it to the laptop (UPLOAD_URL)

  It also serves the latest picture on  http://<esp-ip>/capture
  (used by vision/draw_slots.py to draw the parking slots on a real camera picture).

  Arduino IDE:  Board = "AI Thinker ESP32-CAM"  (esp32 board package 2.0.5 or newer)
  Edit the four settings below, upload, and open the Serial Monitor at 115200 baud.
*/

#include "esp_camera.h"
#include <WiFi.h>
#include <HTTPClient.h>
#include <WebServer.h>

// ===================== EDIT THESE =====================
const char* WIFI_SSID     = "iPhone_bax";
const char* WIFI_PASSWORD = "baha8702ggg";

// The laptop running "npm start" (the server prints this URL when it starts)
const char* UPLOAD_URL    = "http://172.20.10.2:3000/upload";

// Optional shared secret. Must equal the UPLOAD_TOKEN the server was started with.
// Leave empty ("") if the server runs without UPLOAD_TOKEN.
const char* UPLOAD_TOKEN  = "";

const uint32_t CAPTURE_INTERVAL_MS = 10000;   // one picture every 10 seconds

// Flip if the picture is upside-down / mirrored for your mounting
const bool CAMERA_VFLIP   = false;
const bool CAMERA_HMIRROR = false;
// ======================================================

// AI-Thinker ESP32-CAM pin map
#define PWDN_GPIO_NUM     32
#define RESET_GPIO_NUM    -1
#define XCLK_GPIO_NUM      0
#define SIOD_GPIO_NUM     26
#define SIOC_GPIO_NUM     27
#define Y9_GPIO_NUM       35
#define Y8_GPIO_NUM       34
#define Y7_GPIO_NUM       39
#define Y6_GPIO_NUM       36
#define Y5_GPIO_NUM       21
#define Y4_GPIO_NUM       19
#define Y3_GPIO_NUM       18
#define Y2_GPIO_NUM        5
#define VSYNC_GPIO_NUM    25
#define HREF_GPIO_NUM     23
#define PCLK_GPIO_NUM     22

WebServer server(80);
uint32_t nextShotAt = 0;
uint8_t failedInARow = 0;

bool initCamera() {
  camera_config_t config = {};
  config.ledc_channel = LEDC_CHANNEL_0;
  config.ledc_timer   = LEDC_TIMER_0;
  config.pin_d0 = Y2_GPIO_NUM;
  config.pin_d1 = Y3_GPIO_NUM;
  config.pin_d2 = Y4_GPIO_NUM;
  config.pin_d3 = Y5_GPIO_NUM;
  config.pin_d4 = Y6_GPIO_NUM;
  config.pin_d5 = Y7_GPIO_NUM;
  config.pin_d6 = Y8_GPIO_NUM;
  config.pin_d7 = Y9_GPIO_NUM;
  config.pin_xclk = XCLK_GPIO_NUM;
  config.pin_pclk = PCLK_GPIO_NUM;
  config.pin_vsync = VSYNC_GPIO_NUM;
  config.pin_href = HREF_GPIO_NUM;
  config.pin_sccb_sda = SIOD_GPIO_NUM;
  config.pin_sccb_scl = SIOC_GPIO_NUM;
  config.pin_pwdn = PWDN_GPIO_NUM;
  config.pin_reset = RESET_GPIO_NUM;
  config.xclk_freq_hz = 20000000;
  config.pixel_format = PIXFORMAT_JPEG;
  config.grab_mode = CAMERA_GRAB_LATEST;   // never hand out an old buffered picture

  if (psramFound()) {
    config.frame_size = FRAMESIZE_SVGA;    // 800x600 - good detail for YOLO, small upload
    config.jpeg_quality = 10;              // lower number = better quality
    config.fb_count = 2;
    config.fb_location = CAMERA_FB_IN_PSRAM;
  } else {
    config.frame_size = FRAMESIZE_VGA;     // 640x480 without PSRAM
    config.jpeg_quality = 12;
    config.fb_count = 1;
    config.fb_location = CAMERA_FB_IN_DRAM;
  }

  esp_err_t err = esp_camera_init(&config);
  if (err != ESP_OK) {
    Serial.printf("Camera init failed: 0x%x\n", err);
    return false;
  }

  sensor_t* s = esp_camera_sensor_get();
  if (s) {
    s->set_vflip(s, CAMERA_VFLIP ? 1 : 0);
    s->set_hmirror(s, CAMERA_HMIRROR ? 1 : 0);
  }
  return true;
}

// The first picture after a pause can be stale, so throw one away and take another.
camera_fb_t* grabFreshFrame() {
  camera_fb_t* old = esp_camera_fb_get();
  if (old) esp_camera_fb_return(old);
  return esp_camera_fb_get();
}

void connectWiFi() {
  Serial.printf("Connecting to Wi-Fi \"%s\" ", WIFI_SSID);
  WiFi.mode(WIFI_STA);
  WiFi.setSleep(false);                    // steadier connection for a camera
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  uint32_t started = millis();
  while (WiFi.status() != WL_CONNECTED) {
    delay(400);
    Serial.print(".");
    if (millis() - started > 30000) {
      Serial.println("\nWi-Fi failed, restarting...");
      ESP.restart();
    }
  }
  Serial.printf("\nConnected. ESP32-CAM address: http://%s\n", WiFi.localIP().toString().c_str());
  Serial.printf("Capture URL for draw_slots.py: http://%s/capture\n", WiFi.localIP().toString().c_str());
}

bool uploadFrame(camera_fb_t* fb) {
  HTTPClient http;
  http.setTimeout(10000);
  if (!http.begin(UPLOAD_URL)) return false;
  http.addHeader("Content-Type", "image/jpeg");
  if (strlen(UPLOAD_TOKEN) > 0) http.addHeader("X-Upload-Token", UPLOAD_TOKEN);
  int code = http.POST(fb->buf, fb->len);
  http.end();
  Serial.printf("Uploaded %u bytes -> HTTP %d\n", (unsigned)fb->len, code);
  return code >= 200 && code < 300;
}

void sendOnePicture() {
  camera_fb_t* fb = grabFreshFrame();
  if (!fb) {
    Serial.println("Camera capture failed");
    if (++failedInARow >= 5) ESP.restart();
    return;
  }
  bool ok = uploadFrame(fb);
  esp_camera_fb_return(fb);

  if (ok) {
    failedInARow = 0;
  } else if (++failedInARow >= 8) {        // laptop unreachable for ~80 s: reboot and rejoin Wi-Fi
    Serial.println("Too many failed uploads, restarting...");
    ESP.restart();
  }
}

void handleCapture() {
  camera_fb_t* fb = grabFreshFrame();
  if (!fb) {
    server.send(500, "text/plain", "Camera capture failed");
    return;
  }
  server.sendHeader("Cache-Control", "no-store");
  server.send_P(200, "image/jpeg", (const char*)fb->buf, fb->len);
  esp_camera_fb_return(fb);
}

void setup() {
  Serial.begin(115200);
  delay(300);
  Serial.println("\nSmart Parking ESP32-CAM");

  if (!initCamera()) {
    delay(3000);
    ESP.restart();
  }
  connectWiFi();

  server.on("/capture", HTTP_GET, handleCapture);
  server.on("/", HTTP_GET, []() {
    server.send(200, "text/plain", "Smart Parking camera. Latest picture: /capture");
  });
  server.begin();

  nextShotAt = millis() + 2000;            // first picture 2 s after boot
}

void loop() {
  server.handleClient();

  if (WiFi.status() != WL_CONNECTED) {
    Serial.println("Wi-Fi lost, reconnecting...");
    connectWiFi();
  }

  if ((int32_t)(millis() - nextShotAt) >= 0) {
    nextShotAt = millis() + CAPTURE_INTERVAL_MS;   // schedule first, so upload time does not stretch the period
    sendOnePicture();
  }
  delay(5);
}
