/*
  Smart Parking - GATE CONTROLLER  (Arduino Uno)

  What this board does:
    * Entrance barrier (servo 1): opens when the ultrasonic sensor sees a car,
      closes again a few seconds after the car has gone.
      If the parking is FULL, it stays closed and the display shows "FULL".
    * Exit barrier (servo 2): opens when the push button inside the parking is pressed,
      closes again after a few seconds.
    * 4-digit display: "11:20" = 11 free lots out of 20 lots.
      The numbers come from the laptop server, through the ESP32 DevKit,
      which sends one short line such as  11,20  every second to this Uno's pin A5.
      The total is simply the number of slots you drew with draw_slots.py.
      Other screens:  "----"  nothing arrives from the ESP32 (wire TX2 -> A5 / GND / ESP32 not running)
                      "Err"   the ESP32 is running but cannot reach the laptop server
                      "--.--" server reached, but no fresh camera result yet

  TEST WITHOUT THE ESP32: open Serial Monitor (9600 baud, line ending "Newline"),
  type  11,20  and press Enter. The display shows 11.20.
  Type  0,20  and put your hand in front of the sensor: the display shows FULL.
  (The Serial Monitor also prints everything the Uno receives from the ESP32.)

  See WIRING.md for every wire.
*/

#include <Servo.h>
#include <SoftwareSerial.h>

// =====================================================================
//  1) WHICH DISPLAY DO YOU HAVE?   (see WIRING.md, step 1)
// =====================================================================
#define DISPLAY_BARE    1   // 12 pins in two rows of 6, no chip on it (needs 8 x 220 ohm)
#define DISPLAY_TM1637  2   // small blue board with 4 pins: CLK, DIO, VCC, GND
#define DISPLAY_TYPE    DISPLAY_BARE

// Only for DISPLAY_BARE:
//   0 = common CATHODE (part number ends in ...AS, e.g. 5641AS, 3461AS)
//   1 = common ANODE   (part number ends in ...BS, e.g. 5641BS, 3461BS)
// If the display shows nothing or garbage, change this and upload again.
#define COMMON_ANODE    0   // 5641AS = common cathode = 0

// =====================================================================
//  2) SETTINGS YOU MAY TUNE
// =====================================================================
const int  ENTRY_DETECT_CM          = 10;    // car closer than this to the sensor -> open the entrance
const unsigned long ENTRY_CLOSE_DELAY_MS = 3000;  // close the entrance this long after the car is gone
const unsigned long EXIT_OPEN_MS    = 4000;  // exit stays open this long after the button press
const bool BLOCK_ENTRY_WHEN_FULL    = true;  // keep the entrance closed when 0 lots are free

// Servo angles. If a barrier moves the wrong way, swap its two numbers.
const int ENTRY_CLOSED_ANGLE = 0;
const int ENTRY_OPEN_ANGLE   = 90;
const int EXIT_CLOSED_ANGLE  = 0;
const int EXIT_OPEN_ANGLE    = 90;
const unsigned long SERVO_STEP_MS = 8;       // smaller = faster barrier movement

const unsigned long DATA_TIMEOUT_MS = 15000; // nothing from the ESP32 for this long -> show "----"

// Bare display only: how many segments may be lit at the same moment.
// 3 keeps every Uno pin well under its 40 mA limit (with 220 ohm resistors).
// If the display is too dim you may try 4; do not go higher without transistors.
const uint8_t SEGMENTS_AT_ONCE = 3;

// =====================================================================
//  3) PINS  (must match WIRING.md)
// =====================================================================
// D0, D1 = USB (uploading + Serial Monitor) - leave them free
const uint8_t PIN_FROM_ESP32  = A5;   // <- ESP32 TX2 (GPIO17), one-way, 9600 baud
const uint8_t PIN_ECHO        = 2;    // HC-SR04 ECHO (needs pin 2 or 3: interrupt)
const uint8_t PIN_TRIG        = 3;    // HC-SR04 TRIG
const uint8_t PIN_ENTRY_SERVO = A2;
const uint8_t PIN_EXIT_SERVO  = A3;
const uint8_t PIN_EXIT_BUTTON = A4;   // other button leg to GND (no resistor needed)

// Receive-only serial port on A5. (SoftwareSerial wants a TX pin too; it is never used,
// so we give it pin 1, which the USB serial already drives.)
SoftwareSerial esp32Link(PIN_FROM_ESP32, 1);

#if DISPLAY_TYPE == DISPLAY_BARE
//                              A  B  C  D  E  F   G   DP
const uint8_t SEG_PINS[8]   = { 4, 5, 6, 7, 8, 9, 10, 11 };
//                              digit1 digit2 digit3 digit4
const uint8_t DIGIT_PINS[4] = { 12,    13,    A0,    A1 };
#else
const uint8_t PIN_TM_CLK = 4;
const uint8_t PIN_TM_DIO = 5;
#endif

// What we last heard from the ESP32 (declared up here so the Arduino IDE knows it early)
enum LinkState { NO_ESP32, NO_SERVER, NO_RESULT, LIVE };

// One barrier = one servo. (Declared up here so the Arduino IDE knows it before any function.)
struct Barrier {
  const char* name;
  uint8_t pin;
  int closedAngle, openAngle;
  Servo servo;
  int angle, target;
  unsigned long lastStepAt;
  bool isOpen;
};

// =====================================================================
//  Display  (shared part)
// =====================================================================
// One byte per digit: bit0=A, bit1=B ... bit6=G, bit7=DP (the dot / colon)
const uint8_t DIGIT_FONT[10] = { 0x3F, 0x06, 0x5B, 0x4F, 0x66, 0x6D, 0x7D, 0x07, 0x7F, 0x6F };
const uint8_t CH_DASH = 0x40, CH_F = 0x71, CH_U = 0x3E, CH_L = 0x38, CH_E = 0x79, CH_R = 0x50;
const uint8_t SEPARATOR = 0x80;      // dot after digit 2 (bare display) or the colon (TM1637)

volatile uint8_t shown[4] = { CH_DASH, CH_DASH | SEPARATOR, CH_DASH, CH_DASH };

void setDisplay(uint8_t d1, uint8_t d2, uint8_t d3, uint8_t d4);

void showNumbers(int freeLots, int totalLots) {
  freeLots  = constrain(freeLots, 0, 99);
  totalLots = constrain(totalLots, 0, 99);
  setDisplay(DIGIT_FONT[freeLots / 10], DIGIT_FONT[freeLots % 10] | SEPARATOR,
             DIGIT_FONT[totalLots / 10], DIGIT_FONT[totalLots % 10]);
}
void showDashes() { setDisplay(CH_DASH, CH_DASH | SEPARATOR, CH_DASH, CH_DASH); }   // "--.--"
void showNoEsp32() { setDisplay(CH_DASH, CH_DASH, CH_DASH, CH_DASH); }               // "----"
void showErr()     { setDisplay(CH_E, CH_R, CH_R, 0); }                              // "Err "
void showFull()   { setDisplay(CH_F, CH_U, CH_L, CH_L); }

#if DISPLAY_TYPE == DISPLAY_BARE
// ---------------------------------------------------------------- bare 12-pin display
// The four digits share the segment wires, so we light them one after another,
// very fast (about 100 times per second) - your eye sees all four at once.
const uint8_t SEG_ON    = COMMON_ANODE ? LOW  : HIGH;
const uint8_t SEG_OFF   = COMMON_ANODE ? HIGH : LOW;
const uint8_t DIGIT_ON  = COMMON_ANODE ? HIGH : LOW;
const uint8_t DIGIT_OFF = COMMON_ANODE ? LOW  : HIGH;
const uint8_t GROUPS    = (8 + SEGMENTS_AT_ONCE - 1) / SEGMENTS_AT_ONCE;
const unsigned long SLOT_US = 10000UL / (4UL * GROUPS);   // whole display redrawn every 10 ms

void displayBegin() {
  for (uint8_t i = 0; i < 4; i++) { digitalWrite(DIGIT_PINS[i], DIGIT_OFF); pinMode(DIGIT_PINS[i], OUTPUT); }
  for (uint8_t i = 0; i < 8; i++) { digitalWrite(SEG_PINS[i], SEG_OFF);   pinMode(SEG_PINS[i], OUTPUT); }
}

void setDisplay(uint8_t d1, uint8_t d2, uint8_t d3, uint8_t d4) {
  shown[0] = d1; shown[1] = d2; shown[2] = d3; shown[3] = d4;
}

// Call as often as possible from loop(). Never use delay() in this sketch.
void displayRefresh() {
  static unsigned long lastSlotAt = 0;
  static uint8_t slot = 0;
  unsigned long now = micros();
  if (now - lastSlotAt < SLOT_US) return;
  lastSlotAt = now;

  uint8_t digit = slot / GROUPS;
  uint8_t first = (slot % GROUPS) * SEGMENTS_AT_ONCE;   // first segment of this group

  for (uint8_t i = 0; i < 4; i++) digitalWrite(DIGIT_PINS[i], DIGIT_OFF);
  for (uint8_t s = 0; s < 8; s++) {
    bool inGroup = (s >= first) && (s < first + SEGMENTS_AT_ONCE);
    bool lit = inGroup && (shown[digit] & (1 << s));
    digitalWrite(SEG_PINS[s], lit ? SEG_ON : SEG_OFF);
  }
  digitalWrite(DIGIT_PINS[digit], DIGIT_ON);

  slot = (slot + 1) % (4 * GROUPS);
}

#else
// ---------------------------------------------------------------- TM1637 module (4 pins)
// The chip on the module keeps the digits lit by itself; we only send it new data.
// Both lines are "open drain": INPUT = let the module's pull-up make it HIGH, OUTPUT LOW = LOW.
void tmDelay()            { delayMicroseconds(100); }
void tmLow(uint8_t pin)   { pinMode(pin, OUTPUT); }   // the pin's output level is LOW (set in displayBegin)
void tmHigh(uint8_t pin)  { pinMode(pin, INPUT); }
void tmStart() { tmLow(PIN_TM_DIO); tmDelay(); }
void tmStop()  { tmLow(PIN_TM_DIO); tmDelay(); tmHigh(PIN_TM_CLK); tmDelay(); tmHigh(PIN_TM_DIO); tmDelay(); }
void tmWrite(uint8_t b) {
  for (uint8_t i = 0; i < 8; i++) {
    tmLow(PIN_TM_CLK); tmDelay();
    if (b & 0x01) tmHigh(PIN_TM_DIO); else tmLow(PIN_TM_DIO);
    tmDelay();
    tmHigh(PIN_TM_CLK); tmDelay();
    b >>= 1;
  }
  tmLow(PIN_TM_CLK); tmHigh(PIN_TM_DIO); tmDelay();   // acknowledge clock
  tmHigh(PIN_TM_CLK); tmDelay();
  if (digitalRead(PIN_TM_DIO) == LOW) tmLow(PIN_TM_DIO);
  tmDelay();
  tmLow(PIN_TM_CLK); tmDelay();
}

void displayBegin() {
  digitalWrite(PIN_TM_CLK, LOW); digitalWrite(PIN_TM_DIO, LOW);
  tmHigh(PIN_TM_CLK); tmHigh(PIN_TM_DIO);
}

void setDisplay(uint8_t d1, uint8_t d2, uint8_t d3, uint8_t d4) {
  uint8_t next[4] = { d1, d2, d3, d4 };
  static bool first = true;
  if (!first && next[0] == shown[0] && next[1] == shown[1] && next[2] == shown[2] && next[3] == shown[3]) return;
  first = false;
  for (uint8_t i = 0; i < 4; i++) shown[i] = next[i];
  tmStart(); tmWrite(0x40); tmStop();                 // "write data, auto address"
  tmStart(); tmWrite(0xC0);                           // start at digit 1
  for (uint8_t i = 0; i < 4; i++) tmWrite(next[i]);
  tmStop();
  tmStart(); tmWrite(0x88 | 7); tmStop();             // display on, brightness 7 (max)
}

void displayRefresh() {}   // nothing to do, the TM1637 chip refreshes itself
#endif

// =====================================================================
//  Numbers from the ESP32  (one line per second)
//     "11,20" -> 11 free of 20        "-" -> server has no fresh result
//     "?"     -> ESP32 cannot reach the laptop server
// =====================================================================
LinkState link = NO_ESP32;
int  freeLots = -1, totalLots = -1;
unsigned long lastLineAt = 0;
bool everHeardEsp32 = false;

void setLink(LinkState s, const __FlashStringHelper* why) {
  if (s != link) Serial.println(why);
  link = s;
  lastLineAt = millis();
  everHeardEsp32 = true;
}

void handleLine(const char* line, bool fromEsp32) {
  int f, t;
  if (sscanf(line, "%d,%d", &f, &t) == 2 && f >= 0 && t > 0 && f <= t) {
    if (link != LIVE || f != freeLots || t != totalLots) {
      Serial.print(fromEsp32 ? F("ESP32 says: ") : F("Typed: "));
      Serial.print(f); Serial.print(F(" free of ")); Serial.println(t);
    }
    freeLots = f; totalLots = t;
    link = LIVE; lastLineAt = millis(); everHeardEsp32 = true;
  } else if (line[0] == '-') {
    setLink(NO_RESULT, F("ESP32 OK, but the server has no fresh result yet (camera/YOLO/slots)"));
  } else if (line[0] == '?') {
    setLink(NO_SERVER, F("ESP32 OK, but it cannot reach the laptop server"));
  } else if (line[0] != '\0') {
    // Garbage here usually means: no common GND between Uno and ESP32, or a loose wire.
    Serial.print(F("Unreadable line: ")); Serial.println(line);
  }
}

// Collects characters from one port and handles each complete line.
void readLinesFrom(Stream& in, char* line, uint8_t& len, bool fromEsp32) {
  while (in.available()) {
    char c = in.read();
    if (c == '\r') continue;
    if (c != '\n') {
      if (len < 15) line[len++] = c;
      continue;
    }
    line[len] = '\0';
    len = 0;
    handleLine(line, fromEsp32);
  }
}

void readEsp32Line() {
  static char fromEsp[16], typed[16];
  static uint8_t espLen = 0, typedLen = 0;
  readLinesFrom(esp32Link, fromEsp, espLen, true);   // the ESP32 on A5
  readLinesFrom(Serial, typed, typedLen, false);     // you, typing in the Serial Monitor
  if (everHeardEsp32 && link != NO_ESP32 && millis() - lastLineAt > DATA_TIMEOUT_MS) {
    Serial.println(F("Nothing from the ESP32 for 15 s - check the TX2 -> A5 wire and GND"));
    link = NO_ESP32;
  }
}

bool dataIsFresh()   { return link == LIVE; }
bool parkingIsFull() { return dataIsFresh() && freeLots == 0; }

// =====================================================================
//  Ultrasonic sensor (HC-SR04) - measured in the background with an interrupt
// =====================================================================
volatile unsigned long echoStartUs = 0;
volatile unsigned long echoWidthUs = 0;
volatile bool echoReady = false;

void echoChanged() {
  if (digitalRead(PIN_ECHO) == HIGH) {
    echoStartUs = micros();
  } else {
    echoWidthUs = micros() - echoStartUs;
    echoReady = true;
  }
}

// Returns true once every 60 ms with a new reading in *cm (-1 = nothing in range).
bool ultrasonicUpdate(int* cm) {
  static unsigned long lastPingAt = 0;
  if (millis() - lastPingAt < 60) return false;
  lastPingAt = millis();

  noInterrupts();
  bool ready = echoReady;
  unsigned long width = echoWidthUs;
  echoReady = false;
  interrupts();

  *cm = -1;
  if (ready && width > 100 && width < 25000) *cm = width / 58;   // 58 us per cm (there and back)

  digitalWrite(PIN_TRIG, HIGH);    // start the next measurement
  delayMicroseconds(10);
  digitalWrite(PIN_TRIG, LOW);
  return true;
}

// =====================================================================
//  Barriers (servos) - move 1 degree at a time so they swing smoothly
// =====================================================================

Barrier entryGate = { "Entrance", PIN_ENTRY_SERVO, ENTRY_CLOSED_ANGLE, ENTRY_OPEN_ANGLE };
Barrier exitGate  = { "Exit",     PIN_EXIT_SERVO,  EXIT_CLOSED_ANGLE,  EXIT_OPEN_ANGLE };

void barrierBegin(Barrier& b) {
  b.angle = b.target = b.closedAngle;
  b.isOpen = false;
  b.servo.write(b.angle);          // set the angle first, so attaching does not jump to 90
  b.servo.attach(b.pin);
  b.lastStepAt = millis();
}

void barrierOpen(Barrier& b, bool open) {
  if (b.isOpen == open) return;
  b.isOpen = open;
  b.target = open ? b.openAngle : b.closedAngle;
  Serial.print(b.name); Serial.println(open ? F(" barrier OPEN") : F(" barrier CLOSED"));
}

void barrierUpdate(Barrier& b) {
  if (b.angle == b.target) {
    // Arrived: switch the servo signal off. The arm stays where it is, and the servo
    // cannot twitch or buzz while it waits.
    if (b.servo.attached() && millis() - b.lastStepAt > 600) b.servo.detach();
    return;
  }
  if (millis() - b.lastStepAt < SERVO_STEP_MS) return;
  if (!b.servo.attached()) { b.servo.write(b.angle); b.servo.attach(b.pin); }
  b.lastStepAt = millis();
  b.angle += (b.target > b.angle) ? 1 : -1;
  b.servo.write(b.angle);
}

// =====================================================================
//  Main program
// =====================================================================
uint8_t nearCount = 0;             // how many readings in a row saw a car
unsigned long carLastSeenAt = 0;
unsigned long exitCloseAt = 0;
unsigned long showFullUntil = 0;

void setup() {
  Serial.begin(9600);               // USB: messages to (and test input from) the Serial Monitor
  esp32Link.begin(9600);            // A5: numbers from the ESP32
  displayBegin();
  showNoEsp32();

  pinMode(PIN_TRIG, OUTPUT);
  digitalWrite(PIN_TRIG, LOW);
  pinMode(PIN_ECHO, INPUT);
  attachInterrupt(digitalPinToInterrupt(PIN_ECHO), echoChanged, CHANGE);

  pinMode(PIN_EXIT_BUTTON, INPUT_PULLUP);   // reads LOW while pressed

  barrierBegin(entryGate);
  barrierBegin(exitGate);

  Serial.println(F("Smart Parking gate controller ready"));
}

void handleEntrance() {
  int cm;
  if (!ultrasonicUpdate(&cm)) return;

  bool near = (cm > 0 && cm <= ENTRY_DETECT_CM);
  if (near) {
    if (nearCount < 255) nearCount++;
    carLastSeenAt = millis();
  } else {
    nearCount = 0;
  }
  bool carWaiting = nearCount >= 3;         // 3 readings in a row (~0.2 s) = really a car

  if (carWaiting && !entryGate.isOpen) {
    if (BLOCK_ENTRY_WHEN_FULL && parkingIsFull()) {
      if (millis() > showFullUntil) Serial.println(F("Car at entrance, but parking is FULL"));
      showFullUntil = millis() + 1500;
    } else {
      Serial.print(F("Car at entrance (")); Serial.print(cm); Serial.println(F(" cm)"));
      barrierOpen(entryGate, true);
    }
  }

  // Close only when nothing has been in front of the sensor for a while
  if (entryGate.isOpen && millis() - carLastSeenAt > ENTRY_CLOSE_DELAY_MS) {
    barrierOpen(entryGate, false);
  }
}

void handleExit() {
  static bool lastReading = HIGH, stable = HIGH;
  static unsigned long changedAt = 0;
  bool reading = digitalRead(PIN_EXIT_BUTTON);
  if (reading != lastReading) { lastReading = reading; changedAt = millis(); }

  if (millis() - changedAt > 30 && reading != stable) {   // 30 ms debounce
    stable = reading;
    if (stable == LOW) {                                     // just pressed
      Serial.println(F("Exit button pressed"));
      barrierOpen(exitGate, true);
      exitCloseAt = millis() + EXIT_OPEN_MS;
    }
  }
  if (exitGate.isOpen && (long)(millis() - exitCloseAt) >= 0) barrierOpen(exitGate, false);
}

void updateDisplay() {
  if (millis() < showFullUntil) { showFull(); return; }
  switch (link) {
    case LIVE:      showNumbers(freeLots, totalLots); break;  // "04.05" = 4 free of 5
    case NO_RESULT: showDashes();  break;                     // "--.--" server OK, no fresh result
    case NO_SERVER: showErr();     break;                     // "Err"   ESP32 can't reach the laptop
    default:        showNoEsp32(); break;                     // "----"  nothing from the ESP32
  }
}

void loop() {
  displayRefresh();
  readEsp32Line();
  handleEntrance();
  handleExit();
  barrierUpdate(entryGate);
  barrierUpdate(exitGate);
  updateDisplay();
}
