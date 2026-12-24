/**
 * simulator.js — Realistic phase-aware telemetry simulator for Demo Mode.
 *
 * Emits the exact same `TelemetrySample` contract as `BleManager` so the UI,
 * HR zone highlights, timers, and future chart/export plugins can be verified
 * without a physical Garmin watch connected.
 */

import { METERS_PER_MILE } from './ble.js?v=9';

function inferTargetsForPhase(phase) {
  if (!phase) {
    return { hr: 138, speedMps: 2.95, cadence: 172 };
  }

  const label = (phase.label || '').toLowerCase();
  let speedMps = 3.05; // ~8:47 /mi
  let cadence = 174;
  let fallbackHr = 142;

  if (label.includes('stride') || label.includes('sprint') || label.includes('fast')) {
    speedMps = 4.35; // ~6:10 /mi
    cadence = 192;
    fallbackHr = 172;
  } else if (label.includes('tempo') || label.includes('threshold')) {
    speedMps = 3.68; // ~7:17 /mi
    cadence = 182;
    fallbackHr = 166;
  } else if (label.includes('steady') || label.includes('marathon')) {
    speedMps = 3.35; // ~8:00 /mi
    cadence = 178;
    fallbackHr = 156;
  } else if (label.includes('recovery') || label.includes('jog')) {
    speedMps = 2.55; // ~10:31 /mi
    cadence = 164;
    fallbackHr = 136;
  } else if (label.includes('warm') || label.includes('cool')) {
    speedMps = 2.75; // ~9:45 /mi
    cadence = 168;
    fallbackHr = 126;
  }

  let hr = fallbackHr;
  if (phase.targetHrMin && phase.targetHrMax) {
    hr = (phase.targetHrMin + phase.targetHrMax) / 2;
  } else if (phase.targetHrMin) {
    hr = phase.targetHrMin + 6;
  } else if (phase.targetHrMax) {
    hr = phase.targetHrMax - 6;
  }

  return { hr, speedMps, cadence };
}

export class TelemetrySimulator extends EventTarget {
  constructor() {
    super();
    this._running = false;
    this._timerId = null;
    this._tickCount = 0;
    this._phase = null;
    this._hr = 124;
    this._speedMps = 2.75;
    this._cadence = 168;
    this._totalDistanceM = 0;
  }

  get isRunning() {
    return this._running;
  }

  setPhaseContext(phase) {
    this._phase = phase || null;
  }

  start(phase = null) {
    if (phase) this._phase = phase;
    if (this._running) return;
    this._running = true;
    this._tickCount = 0;

    // Emit an immediate sample so the dashboard updates on toggle without 1s lag.
    this._step();
    this._timerId = setInterval(() => this._step(), 1000);
  }

  stop() {
    if (!this._running) return;
    this._running = false;
    if (this._timerId !== null) {
      clearInterval(this._timerId);
      this._timerId = null;
    }
  }

  _step() {
    this._tickCount += 1;
    const target = inferTargetsForPhase(this._phase);

    // Smooth physiological convergence + gentle sine wave so HR exercises
    // target zone boundaries naturally during demos.
    const hrWave = Math.sin(this._tickCount / 7) * 5.5;
    const hrNoise = (Math.random() - 0.5) * 1.6;
    this._hr += (target.hr + hrWave - this._hr) * 0.25 + hrNoise;

    const speedWave = Math.sin(this._tickCount / 11) * 0.06;
    const speedNoise = (Math.random() - 0.5) * 0.03;
    this._speedMps += (target.speedMps + speedWave - this._speedMps) * 0.35 + speedNoise;
    this._speedMps = Math.max(1.5, this._speedMps);

    const cadenceNoise = (Math.random() - 0.5) * 1.5;
    this._cadence += (target.cadence - this._cadence) * 0.3 + cadenceNoise;

    this._totalDistanceM += this._speedMps;

    const sample = {
      timestamp: Date.now(),
      hr: Math.round(this._hr),
      speedMps: Number(this._speedMps.toFixed(3)),
      paceSecPerMile: METERS_PER_MILE / this._speedMps,
      cadence: Math.round(this._cadence),
      totalDistanceM: Math.round(this._totalDistanceM),
      source: 'sim',
    };

    this.dispatchEvent(new CustomEvent('telemetry', { detail: sample }));
  }
}
