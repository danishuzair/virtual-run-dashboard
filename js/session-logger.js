/**
 * session-logger.js — Per-segment telemetry recorder & physiological stats calculator.
 *
 * Aggregates live BLE (or Demo) telemetry per workout phase/segment so completed
 * runs contain clean coaching metrics for Google Sheets & Gemini analysis:
 * - Avg/Min/Max HR, Avg Pace (min/mi), Avg Cadence (spm)
 * - % Time Below / In / Above Target HR Zone
 * - HR Drift (Aerobic Decoupling %) comparing first-half vs second-half efficiency
 */

import { METERS_PER_MILE, formatPaceMinPerMile } from './ble.js?v=9';
import { formatClock } from './workout-engine.js?v=9';

const MIN_SAMPLES_FOR_DRIFT = 10;
const MIN_MOVING_SPEED_MPS = 0.4;
const MAX_SAMPLE_DT_SEC = 5;

function round1(n) {
  return Math.round(n * 10) / 10;
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

function computeDriftPct(samples) {
  if (!samples || samples.length < MIN_SAMPLES_FOR_DRIFT) return null;

  const mid = Math.floor(samples.length / 2);
  const first = samples.slice(0, mid);
  const second = samples.slice(mid);

  // Prefer pace-normalized aerobic decoupling (Efficiency Factor = speed / HR)
  const firstEf = first.filter((s) => s.hr > 0 && s.speedMps >= MIN_MOVING_SPEED_MPS);
  const secondEf = second.filter((s) => s.hr > 0 && s.speedMps >= MIN_MOVING_SPEED_MPS);

  if (firstEf.length >= 4 && secondEf.length >= 4) {
    const ef1 = firstEf.reduce((sum, s) => sum + s.speedMps / s.hr, 0) / firstEf.length;
    const ef2 = secondEf.reduce((sum, s) => sum + s.speedMps / s.hr, 0) / secondEf.length;
    if (ef1 > 0) {
      return round1(((ef1 - ef2) / ef1) * 100);
    }
  }

  // Fallback to pure HR drift % when RSC speed isn't present
  const firstHr = first.filter((s) => s.hr > 0);
  const secondHr = second.filter((s) => s.hr > 0);
  if (firstHr.length >= 4 && secondHr.length >= 4) {
    const hr1 = firstHr.reduce((sum, s) => sum + s.hr, 0) / firstHr.length;
    const hr2 = secondHr.reduce((sum, s) => sum + s.hr, 0) / secondHr.length;
    if (hr1 > 0) {
      return round1(((hr2 - hr1) / hr1) * 100);
    }
  }

  return null;
}

function summarizeSamples(samples, targetHrMin, targetHrMax) {
  const hrs = samples.map((s) => s.hr).filter((v) => v !== null && v !== undefined && v > 0);
  const speeds = samples
    .map((s) => s.speedMps)
    .filter((v) => v !== null && v !== undefined && v >= MIN_MOVING_SPEED_MPS);
  const cadences = samples
    .map((s) => s.cadence)
    .filter((v) => v !== null && v !== undefined && v > 0);

  const avgHr = hrs.length ? Math.round(hrs.reduce((a, b) => a + b, 0) / hrs.length) : null;
  const minHr = hrs.length ? Math.min(...hrs) : null;
  const maxHr = hrs.length ? Math.max(...hrs) : null;

  const avgSpeedMps = speeds.length ? speeds.reduce((a, b) => a + b, 0) / speeds.length : null;
  const avgPaceSecPerMile = avgSpeedMps ? METERS_PER_MILE / avgSpeedMps : null;
  const avgPace = formatPaceMinPerMile(avgPaceSecPerMile);

  const avgCadence = cadences.length
    ? Math.round(cadences.reduce((a, b) => a + b, 0) / cadences.length)
    : null;

  let pctBelowZone = null;
  let pctInZone = null;
  let pctAboveZone = null;

  const hasTarget = targetHrMin !== null || targetHrMax !== null;
  if (hasTarget && hrs.length > 0) {
    let below = 0;
    let inZone = 0;
    let above = 0;
    for (const hr of hrs) {
      if (targetHrMin !== null && hr < targetHrMin) below += 1;
      else if (targetHrMax !== null && hr > targetHrMax) above += 1;
      else inZone += 1;
    }
    pctBelowZone = Math.round((below / hrs.length) * 100);
    pctInZone = Math.round((inZone / hrs.length) * 100);
    pctAboveZone = Math.round((above / hrs.length) * 100);
  }

  return {
    sampleCount: samples.length,
    avgHr,
    minHr,
    maxHr,
    avgPaceSecPerMile: avgPaceSecPerMile ? Math.round(avgPaceSecPerMile) : null,
    avgPace: avgPace === '--:--' ? '' : avgPace,
    avgCadence,
    pctBelowZone,
    pctInZone,
    pctAboveZone,
    hrDriftPct: computeDriftPct(samples),
  };
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function slugify(text) {
  return String(text || 'run')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 28) || 'run';
}

export class SessionLogger {
  constructor() {
    this.reset();
  }

  get isActive() {
    return this._active;
  }

  get liveDistanceMi() {
    return this._totalDistanceM > 0 ? round2(this._totalDistanceM / METERS_PER_MILE) : 0;
  }

  reset() {
    this._active = false;
    this._startedAt = null;
    this._workout = null;
    this._source = null;
    this._segments = new Map(); // phaseIndex -> { phase, actualSec, distanceM, samples: [] }
    this._allSamples = [];
    this._totalDistanceM = 0;
    this._lastSpeedTimestampMs = null;
    this._zoneStats = { below: 0, inZone: 0, above: 0, total: 0 };
  }

  startSession(workout, source = null) {
    this.reset();
    if (!workout) return;
    this._active = true;
    this._startedAt = new Date();
    this._workout = workout;
    this._source = source;
  }

  recordTick(snapshot) {
    if (!this._active || !snapshot || !snapshot.phase) return;
    const entry = this._ensureSegment(snapshot.phaseIndex, snapshot.phase);
    entry.actualSec = Math.max(entry.actualSec, snapshot.phaseElapsedSec);
  }

  recordTelemetry(sample, snapshot) {
    if (!this._active || !sample || !snapshot || !snapshot.phase) return;

    if (!this._source && sample.source) {
      this._source = sample.source;
    } else if (sample.source === 'ble') {
      // Real watch telemetry takes precedence over initial unknown/sim source
      this._source = 'ble';
    }

    const entry = this._ensureSegment(snapshot.phaseIndex, snapshot.phase);
    entry.actualSec = Math.max(entry.actualSec, snapshot.phaseElapsedSec);

    const point = {
      t: sample.timestamp || Date.now(),
      hr: sample.hr ?? null,
      speedMps: sample.speedMps ?? null,
      cadence: sample.cadence ?? null,
    };

    // Integrate distance (meters) from speed * delta-t (capped to avoid pause jumps)
    if (point.speedMps !== null && point.speedMps >= MIN_MOVING_SPEED_MPS) {
      if (this._lastSpeedTimestampMs !== null) {
        const dtSec = (point.t - this._lastSpeedTimestampMs) / 1000;
        if (dtSec > 0 && dtSec <= MAX_SAMPLE_DT_SEC) {
          const deltaM = point.speedMps * dtSec;
          this._totalDistanceM += deltaM;
          entry.distanceM += deltaM;
        }
      }
      this._lastSpeedTimestampMs = point.t;
    } else if (point.speedMps !== null) {
      this._lastSpeedTimestampMs = point.t;
    }

    entry.samples.push(point);
    this._allSamples.push(point);

    // Accumulate overall target-HR adherence across phases that specify a target zone
    const { targetHrMin, targetHrMax } = snapshot.phase;
    if (point.hr !== null && point.hr > 0 && (targetHrMin !== null || targetHrMax !== null)) {
      this._zoneStats.total += 1;
      if (targetHrMin !== null && point.hr < targetHrMin) this._zoneStats.below += 1;
      else if (targetHrMax !== null && point.hr > targetHrMax) this._zoneStats.above += 1;
      else this._zoneStats.inZone += 1;
    }
  }

  finalizeSession({ totalElapsedSec, rpe = null, notes = '' } = {}) {
    if (!this._active || !this._workout) return null;

    const finishedAt = new Date();
    const startedAt = this._startedAt || finishedAt;
    const date = `${startedAt.getFullYear()}-${pad2(startedAt.getMonth() + 1)}-${pad2(startedAt.getDate())}`;
    const startTime = `${pad2(startedAt.getHours())}:${pad2(startedAt.getMinutes())}`;
    const runId = `${date}_${pad2(startedAt.getHours())}${pad2(startedAt.getMinutes())}${pad2(startedAt.getSeconds())}_${slugify(this._workout.name)}`;

    const durationSec = Math.max(1, Math.round(Number(totalElapsedSec) || 0));

    // Summarize overall workout metrics
    const overall = summarizeSamples(this._allSamples, null, null);
    const pctBelowZone =
      this._zoneStats.total > 0 ? Math.round((this._zoneStats.below / this._zoneStats.total) * 100) : null;
    const pctInZone =
      this._zoneStats.total > 0 ? Math.round((this._zoneStats.inZone / this._zoneStats.total) * 100) : null;
    const pctAboveZone =
      this._zoneStats.total > 0 ? Math.round((this._zoneStats.above / this._zoneStats.total) * 100) : null;

    // Summarize every touched segment in phase order
    const segments = [...this._segments.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([idx, seg]) => {
        const stats = summarizeSamples(seg.samples, seg.phase.targetHrMin, seg.phase.targetHrMax);
        return {
          phaseIndex: idx + 1,
          phaseLabel: seg.phase.label,
          plannedSec: seg.phase.durationSec,
          actualSec: Math.max(seg.actualSec, seg.samples.length > 0 ? 1 : 0),
          targetHrMin: seg.phase.targetHrMin,
          targetHrMax: seg.phase.targetHrMax,
          avgHr: stats.avgHr,
          minHr: stats.minHr,
          maxHr: stats.maxHr,
          avgPace: stats.avgPace,
          avgCadence: stats.avgCadence,
          pctBelowZone: stats.pctBelowZone,
          pctInZone: stats.pctInZone,
          pctAboveZone: stats.pctAboveZone,
          hrDriftPct: stats.hrDriftPct,
          distanceMi: seg.distanceM > 0 ? round2(seg.distanceM / METERS_PER_MILE) : null,
        };
      });

    const totalDistanceMi =
      this._totalDistanceM > 0 ? round2(this._totalDistanceM / METERS_PER_MILE) : null;

    const record = {
      runId,
      date,
      startTime,
      startedAtIso: startedAt.toISOString(),
      finishedAtIso: finishedAt.toISOString(),
      workoutId: this._workout.id,
      workoutName: this._workout.name,
      source: this._source || 'manual',
      durationSec,
      durationFmt: formatClock(durationSec),
      distanceMi: totalDistanceMi,
      avgHr: overall.avgHr,
      minHr: overall.minHr,
      maxHr: overall.maxHr,
      avgPace: overall.avgPace,
      avgCadence: overall.avgCadence,
      pctBelowZone,
      pctInZone,
      pctAboveZone,
      hrDriftPct: overall.hrDriftPct,
      rpe,
      notes: String(notes || '').trim(),
      syncStatus: 'local',
      segments,
    };

    this.reset();
    return record;
  }

  _ensureSegment(phaseIndex, phase) {
    if (!this._segments.has(phaseIndex)) {
      this._segments.set(phaseIndex, {
        phase: { ...phase },
        actualSec: 0,
        distanceM: 0,
        samples: [],
      });
    }
    return this._segments.get(phaseIndex);
  }
}

/**
 * Formats a completed run as a crisp Markdown summary ready to paste into Gemini.
 */
export function formatRunForGeminiMarkdown(run) {
  if (!run) return '';
  const lines = [
    `### Treadmill Run: ${run.workoutName} (${run.date} ${run.startTime})`,
    `- **Duration:** ${run.durationFmt}${run.distanceMi ? ` | **Distance:** ${run.distanceMi} mi` : ''} | **Source:** ${run.source}`,
    `- **Avg / Max HR:** ${run.avgHr ?? '--'} / ${run.maxHr ?? '--'} bpm`,
    `- **Avg Pace:** ${run.avgPace || '--:--'} min/mi | **Avg Cadence:** ${run.avgCadence ?? '--'} spm`,
  ];

  if (run.pctInZone !== null && run.pctInZone !== undefined) {
    lines.push(
      `- **Target HR Adherence:** ${run.pctInZone}% in zone (${run.pctBelowZone ?? 0}% below, ${run.pctAboveZone ?? 0}% above)`
    );
  }
  if (run.hrDriftPct !== null && run.hrDriftPct !== undefined) {
    lines.push(`- **HR Drift (Decoupling):** ${run.hrDriftPct}%`);
  }
  if (run.rpe) lines.push(`- **RPE / Feel:** ${run.rpe}`);
  if (run.notes) lines.push(`- **Notes:** ${run.notes}`);

  if (Array.isArray(run.segments) && run.segments.length > 0) {
    lines.push('', '| # | Segment | Time | Dist (mi) | Target HR | Avg/Max HR | Pace | Cadence | In Zone | Drift |');
    lines.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |');
    for (const s of run.segments) {
      const target =
        s.targetHrMin || s.targetHrMax ? `${s.targetHrMin ?? ''}–${s.targetHrMax ?? ''}` : '—';
      lines.push(
        `| ${s.phaseIndex} | ${s.phaseLabel} | ${formatClock(s.actualSec)} | ${s.distanceMi ?? '—'} | ${target} | ${s.avgHr ?? '--'}/${s.maxHr ?? '--'} | ${s.avgPace || '--:--'} | ${s.avgCadence ?? '--'} | ${s.pctInZone !== null && s.pctInZone !== undefined ? `${s.pctInZone}%` : '—'} | ${s.hrDriftPct !== null && s.hrDriftPct !== undefined ? `${s.hrDriftPct}%` : '—'} |`
      );
    }
  }

  return lines.join('\n');
}
