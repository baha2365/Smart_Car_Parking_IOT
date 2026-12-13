'use strict';

/**
 * Keeps ONE long-lived Python process (vision/detector.py) running so the
 * YOLO model is loaded once, not on every picture.
 *
 * Protocol (one JSON object per line):
 *   node   -> python : {"id": 7, "image": "/abs/path/frame.jpg"}
 *   python -> node   : {"type":"ready"}
 *                      {"type":"result","id":7,"slots":[{"id":1,"occupied":true},...], ...}
 *                      {"type":"error","id":7,"message":"..."}
 *
 * Picture lifecycle: every picture file is deleted as soon as it has been
 * analysed. If a newer picture arrives while one is still being analysed (or
 * while the model is still loading), the older waiting picture is deleted and
 * replaced by the newer one - only the latest picture is ever kept.
 */

const { spawn } = require('child_process');
const readline = require('readline');
const fs = require('fs');
const EventEmitter = require('events');

class VisionWorker extends EventEmitter {
  constructor({ python, script, cwd, env }) {
    super();
    this.python = python;
    this.script = script;
    this.cwd = cwd;
    this.env = env || {};
    this.proc = null;
    this.ready = false;
    this.stopped = false;
    this.current = null; // { id, file, startedAt }
    this.pending = null; // file path waiting for its turn
    this.seq = 0;
    this.restartDelay = 2000;
  }

  start() {
    this.stopped = false;
    this._spawn();
  }

  stop() {
    this.stopped = true;
    if (this.proc) this.proc.kill();
    if (this.pending) this._discard(this.pending);
    if (this.current) this._discard(this.current.file);
    this.pending = null;
    this.current = null;
  }

  /** Queue a picture for analysis. The worker owns (and deletes) the file. */
  submit(file) {
    if (this.pending) this._discard(this.pending); // superseded by the newer picture
    this.pending = file;
    this._pump();
  }

  _discard(file) {
    fs.unlink(file, () => {});
  }

  _pump() {
    if (!this.ready || this.current || !this.pending || !this.proc) return;
    const file = this.pending;
    this.pending = null;
    this.current = { id: ++this.seq, file, startedAt: Date.now() };
    this.proc.stdin.write(JSON.stringify({ id: this.current.id, image: file }) + '\n');
  }

  _spawn() {
    const proc = spawn(this.python, ['-u', this.script], {
      cwd: this.cwd,
      env: { ...process.env, ...this.env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.proc = proc;

    let down = false;
    const onDown = (why) => {
      if (down) return;
      down = true;
      this._handleDown(why);
    };
    proc.on('error', (e) => onDown(`could not start "${this.python}": ${e.message}`));
    proc.on('exit', (code, sig) => onDown(`Python worker stopped (${code !== null ? 'code ' + code : sig})`));
    proc.stdin.on('error', () => {}); // a dying worker must not crash the server

    readline.createInterface({ input: proc.stdout }).on('line', (line) => {
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        this.emit('log', line);
        return;
      }
      this._onMessage(msg);
    });
    readline.createInterface({ input: proc.stderr }).on('line', (line) => this.emit('log', line));
  }

  _onMessage(msg) {
    if (msg.type === 'ready') {
      this.ready = true;
      this.restartDelay = 2000;
      this.emit('ready');
      this._pump();
      return;
    }
    if (msg.type !== 'result' && msg.type !== 'error') return;
    const job = this.current;
    if (!job || msg.id !== job.id) return;
    this.current = null;
    this._discard(job.file); // old picture removed entirely
    if (msg.type === 'result') this.emit('result', { ...msg, totalMs: Date.now() - job.startedAt });
    else this.emit('failure', msg.message || 'unknown error');
    this._pump();
  }

  _handleDown(why) {
    this.ready = false;
    this.proc = null;
    if (this.current) {
      this._discard(this.current.file);
      this.current = null;
    }
    if (this.stopped) return;
    this.emit('down', why, this.restartDelay);
    setTimeout(() => !this.stopped && this._spawn(), this.restartDelay);
    this.restartDelay = Math.min(this.restartDelay * 2, 15000);
  }
}

module.exports = { VisionWorker };
