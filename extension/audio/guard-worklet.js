// The Ear condom: turns the stream's sound down wherever it gets louder than the limit the viewer set, to the
// limit, and back up smoothly once it's quieter again (a limiter: nothing goes silent). It comes last on the sound's
// way, after Twitch's volume and the music filter: what it measures is what's heard, but for Windows' own volume.
//
// Loudness is the RMS of a short window (WINDOW_S, both channels), in dB of full scale. The sound is held back half
// that window, so the window is centred on the sample going out: the gain is down before a loud moment is heard.
// The gain falls fast (ATTACK_S), stays down HOLD_S (no pumping between syllables) and comes back slowly (RELEASE_S).
// Every REPORT_S, while someone watches (the hub's graph), it tells the loudest level it measured in that time.
"use strict";

{
  const WINDOW_S = 0.01;
  const ATTACK_S = 0.0015; // time constants
  const HOLD_S = 0.1;
  const RELEASE_S = 0.2;
  const REPORT_S = 0.05;
  const FLOOR_DB = -90; // silence, as told
  const NEAR = Math.pow(10, 1 / 20); // a gain within 1 dB of the one held keeps it held

  class Guard {
    constructor(rate, limitDb = -6) {
      this.window = Math.max(2, Math.round(WINDOW_S * rate));
      this.delay = this.window >> 1;
      this.powers = new Float64Array(this.window); // the window's powers, a ring
      this.sum = 0;
      this.at = 0;
      this.held = [new Float32Array(this.delay), new Float32Array(this.delay)]; // the sound held back, a ring
      this.heldAt = 0;
      this.attack = 1 - Math.exp(-1 / (ATTACK_S * rate));
      this.release = 1 - Math.exp(-1 / (RELEASE_S * rate));
      this.holdFor = Math.round(HOLD_S * rate);
      this.hold = 0;
      this.target = 1;
      this.gain = 1;
      this.reportEvery = Math.round(REPORT_S * rate);
      this.reportCount = 0;
      this.loudest = 0; // the most power in a window since the last report
      this.lowest = 1; // the lowest gain since then
      this.setLimit(limitDb);
    }

    setLimit(db) {
      this.limitDb = db;
      this.limitPower = Math.pow(10, db / 10);
    }

    // One block, in place: left and right (the same array for mono). report(level dB, gain dB) every REPORT_S.
    process(left, right, report) {
      for (let i = 0; i < left.length; i++) {
        const l = left[i], r = right[i];
        const power = (l * l + r * r) / 2;
        this.sum += power - this.powers[this.at];
        this.powers[this.at] = power;
        this.at = (this.at + 1) % this.window;
        const mean = Math.max(0, this.sum / this.window); // (rounding can leave a hair below 0 after silence)
        if (mean > this.loudest) this.loudest = mean;
        const want = mean > this.limitPower ? Math.sqrt(this.limitPower / mean) : 1;
        if (want <= this.target) {
          this.target = want;
          this.hold = this.holdFor;
        } else if (want <= this.target * NEAR) { // (still about as loud: a steady loud sound wavers a little)
          this.hold = this.holdFor;
        } else if (this.hold > 0) {
          this.hold--;
        } else {
          this.target = want;
        }
        this.gain += (this.target - this.gain) * (this.target < this.gain ? this.attack : this.release);
        if (this.gain < this.lowest) this.lowest = this.gain;
        const outL = this.held[0][this.heldAt], outR = this.held[1][this.heldAt];
        this.held[0][this.heldAt] = l;
        this.held[1][this.heldAt] = r;
        this.heldAt = (this.heldAt + 1) % this.delay;
        left[i] = outL * this.gain;
        if (right !== left) right[i] = outR * this.gain;
        if (++this.reportCount >= this.reportEvery) {
          this.reportCount = 0;
          if (report) report(Guard.db(this.loudest), 20 * Math.log10(Math.max(this.lowest, 1e-9)));
          this.loudest = 0;
          this.lowest = 1;
        }
      }
    }

    static db(power) {
      return power > 0 ? Math.max(FLOOR_DB, 10 * Math.log10(power)) : FLOOR_DB;
    }
  }

  if (typeof AudioWorkletProcessor !== "undefined") {
    class MorGuard extends AudioWorkletProcessor {
      constructor(options) {
        super();
        const given = (options && options.processorOptions) || {};
        this.guard = new Guard(sampleRate, typeof given.limitDb === "number" ? given.limitDb : -6);
        this.watched = false;
        this.port.onmessage = (event) => {
          const message = event.data;
          if (message.type === "limit") this.guard.setLimit(message.db);
          else if (message.type === "stop") this.stopped = true; // (done with: it ends, never runs on unheard)
          else if (message.type === "watch") this.watched = message.on;
        };
        this.report = (level, gain) => {
          if (this.watched) this.port.postMessage({ type: "level", level, gain });
        };
      }

      process(inputs, outputs) {
        if (this.stopped) return false;
        const input = inputs[0];
        const output = outputs[0];
        const frames = output[0].length;
        if (!this.left || this.left.length !== frames) { // (made once: nothing new each block on the sound's thread)
          this.left = new Float32Array(frames);
          this.right = new Float32Array(frames);
        }
        const { left, right } = this;
        left.fill(0);
        right.fill(0);
        if (input && input.length) { // (nothing coming in: silence goes through the held sound, so it plays out)
          left.set(input[0]);
          right.set(input.length > 1 ? input[1] : input[0]);
        }
        this.guard.process(left, right, this.report);
        for (let ch = 0; ch < output.length; ch++) output[ch].set(ch === 0 ? left : right);
        return true;
      }
    }
    registerProcessor("mor-guard", MorGuard);
  }

  if (typeof module !== "undefined") module.exports = { Guard, WINDOW_S, HOLD_S, RELEASE_S, REPORT_S, FLOOR_DB };
}
