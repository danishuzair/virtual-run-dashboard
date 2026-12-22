/**
 * workout-engine.js — Drift-free structured workout timer & phase state machine.
 *
 * Uses wall-clock delta timing (Date.now) so timers stay accurate even if mobile
 * browsers throttle setInterval ticks slightly.
 *
 * Events emitted via EventTarget:
 * - 'tick':            Snapshot update (fired on state changes & every second change)
 * - 'phaseStart':      { phase, phaseIndex, nextPhase, isWorkoutStart }
 * - 'phaseWarning':    { secondsRemaining, phase, nextPhase }
 * - 'workoutComplete': { totalElapsedSec, workout }
 * - 'stateChange':     { status }
 *
 * Extension hook: Subscribe to 'phaseStart' & 'tick' to record phase markers for
 * FIT/TCX/CSV session export or compute per-phase HR drift (aerobic decoupling).
 */

export const WORKOUT_STATUS = {
  IDLE: 'idle',
  RUNNING: 'running',
  PAUSED: 'paused',
  COMPLETED: 'completed',
};

const WARNING_LEAD_SEC = 10;
const MIN_PHASE_DURATION_FOR_WARNING_SEC = 15;
const TICK_INTERVAL_MS = 200;

export function getTotalDurationSec(workout) {
  if (!workout || !Array.isArray(workout.phases)) return 0;
  return workout.phases.reduce((sum, p) => sum + Math.max(0, Number(p.durationSec) || 0), 0);
}

export function formatClock(totalSeconds) {
  const clamped = Math.max(0, Math.floor(Number(totalSeconds) || 0));
  const hours = Math.floor(clamped / 3600);
  const minutes = Math.floor((clamped % 3600) / 60);
  const seconds = clamped % 60;
  const mm = hours > 0 ? String(minutes).padStart(2, '0') : String(minutes);
  const ss = String(seconds).padStart(2, '0');
  return hours > 0 ? `${hours}:${mm}:${ss}` : `${mm}:${ss}`;
}

export class WorkoutEngine extends EventTarget {
  constructor(initialWorkout = null) {
    super();
    this._workout = null;
    this._status = WORKOUT_STATUS.IDLE;
    this._phaseIndex = 0;
    this._totalElapsedMs = 0;
    this._phaseElapsedMs = 0;
    this._lastTickMs = null;
    this._timerId = null;
    this._warningFiredForPhase = false;
    this._lastEmittedTotalSec = -1;
    this._lastEmittedRemSec = -1;

    if (initialWorkout) {
      this.loadWorkout(initialWorkout);
    }
  }

  get status() {
    return this._status;
  }

  get workout() {
    return this._workout;
  }

  loadWorkout(workout) {
    this._stopInterval();
    this._workout = workout;
    this._status = WORKOUT_STATUS.IDLE;
    this._phaseIndex = 0;
    this._totalElapsedMs = 0;
    this._phaseElapsedMs = 0;
    this._lastTickMs = null;
    this._warningFiredForPhase = false;
    this._lastEmittedTotalSec = -1;
    this._lastEmittedRemSec = -1;
    this._emitStateChange();
    this._emitTick(true);
  }

  start() {
    if (!this._workout || !this._workout.phases?.length) return;
    if (this._status === WORKOUT_STATUS.RUNNING) return;

    if (this._status === WORKOUT_STATUS.COMPLETED) {
      this._phaseIndex = 0;
      this._totalElapsedMs = 0;
      this._phaseElapsedMs = 0;
      this._warningFiredForPhase = false;
    }

    const isWorkoutStart = this._status === WORKOUT_STATUS.IDLE || this._status === WORKOUT_STATUS.COMPLETED;
    this._status = WORKOUT_STATUS.RUNNING;
    this._lastTickMs = Date.now();
    this._startInterval();
    this._emitStateChange();

    if (isWorkoutStart) {
      this._emitPhaseStart(true);
    }
    this._emitTick(true);
  }

  pause() {
    if (this._status !== WORKOUT_STATUS.RUNNING) return;
    this._advanceClock(Date.now());
    this._stopInterval();
    this._status = WORKOUT_STATUS.PAUSED;
    this._lastTickMs = null;
    this._emitStateChange();
    this._emitTick(true);
  }

  resume() {
    if (this._status !== WORKOUT_STATUS.PAUSED) return;
    this._status = WORKOUT_STATUS.RUNNING;
    this._lastTickMs = Date.now();
    this._startInterval();
    this._emitStateChange();
    this._emitTick(true);
  }

  toggleStartPause() {
    if (this._status === WORKOUT_STATUS.RUNNING) {
      this.pause();
    } else if (this._status === WORKOUT_STATUS.PAUSED) {
      this.resume();
    } else {
      this.start();
    }
  }

  skipPhase() {
    if (!this._workout || !this._workout.phases?.length) return;
    if (this._status === WORKOUT_STATUS.COMPLETED) return;

    if (this._status === WORKOUT_STATUS.RUNNING) {
      this._advanceClock(Date.now());
    }

    const nextIdx = this._phaseIndex + 1;
    if (nextIdx >= this._workout.phases.length) {
      this._completeWorkout();
      return;
    }

    this._phaseIndex = nextIdx;
    this._phaseElapsedMs = 0;
    this._warningFiredForPhase = false;
    if (this._status === WORKOUT_STATUS.RUNNING) {
      this._lastTickMs = Date.now();
      this._emitPhaseStart(false);
    }
    this._emitTick(true);
  }

  reset() {
    this._stopInterval();
    this._status = WORKOUT_STATUS.IDLE;
    this._phaseIndex = 0;
    this._totalElapsedMs = 0;
    this._phaseElapsedMs = 0;
    this._lastTickMs = null;
    this._warningFiredForPhase = false;
    this._lastEmittedTotalSec = -1;
    this._lastEmittedRemSec = -1;
    this._emitStateChange();
    this._emitTick(true);
  }

  /**
   * Exposed for deterministic unit testing and internal interval loop.
   */
  tick(nowMs = Date.now()) {
    if (this._status !== WORKOUT_STATUS.RUNNING) return;
    this._advanceClock(nowMs);
  }

  getSnapshot() {
    const phases = this._workout?.phases ?? [];
    const totalDurationSec = getTotalDurationSec(this._workout);
    const phase = phases[this._phaseIndex] ?? null;
    const nextPhase = phases[this._phaseIndex + 1] ?? null;

    const totalElapsedSec = Math.floor(this._totalElapsedMs / 1000);
    const phaseDurationSec = phase ? phase.durationSec : 0;
    const phaseElapsedSec = Math.min(phaseDurationSec, Math.floor(this._phaseElapsedMs / 1000));
    const phaseRemainingSec =
      this._status === WORKOUT_STATUS.COMPLETED
        ? 0
        : Math.max(0, Math.ceil((phaseDurationSec * 1000 - this._phaseElapsedMs) / 1000));

    const completedPriorSec = phases
      .slice(0, this._phaseIndex)
      .reduce((sum, p) => sum + p.durationSec, 0);
    const plannedPositionSec =
      this._status === WORKOUT_STATUS.COMPLETED
        ? totalDurationSec
        : Math.min(totalDurationSec, completedPriorSec + this._phaseElapsedMs / 1000);

    const workoutProgressPct =
      totalDurationSec > 0 ? Math.min(100, (plannedPositionSec / totalDurationSec) * 100) : 0;
    const phaseProgressPct =
      phaseDurationSec > 0
        ? Math.min(100, (this._phaseElapsedMs / (phaseDurationSec * 1000)) * 100)
        : 0;

    return {
      status: this._status,
      workout: this._workout,
      phaseIndex: this._phaseIndex,
      phaseCount: phases.length,
      phase,
      nextPhase,
      totalElapsedSec,
      totalDurationSec,
      phaseElapsedSec,
      phaseRemainingSec,
      workoutProgressPct,
      phaseProgressPct,
    };
  }

  _startInterval() {
    this._stopInterval();
    this._timerId = setInterval(() => this.tick(Date.now()), TICK_INTERVAL_MS);
  }

  _stopInterval() {
    if (this._timerId !== null) {
      clearInterval(this._timerId);
      this._timerId = null;
    }
  }

  _advanceClock(nowMs) {
    if (this._lastTickMs === null) {
      this._lastTickMs = nowMs;
      return;
    }

    const deltaMs = Math.max(0, nowMs - this._lastTickMs);
    this._lastTickMs = nowMs;
    if (deltaMs === 0) return;

    this._totalElapsedMs += deltaMs;
    this._phaseElapsedMs += deltaMs;

    const phases = this._workout?.phases ?? [];

    // Advance across phase boundaries if elapsed exceeds current phase duration.
    while (this._status === WORKOUT_STATUS.RUNNING && this._phaseIndex < phases.length) {
      const currentPhase = phases[this._phaseIndex];
      const currentDurationMs = currentPhase.durationSec * 1000;

      if (this._phaseElapsedMs >= currentDurationMs) {
        const overflowMs = this._phaseElapsedMs - currentDurationMs;
        if (this._phaseIndex + 1 < phases.length) {
          this._phaseIndex += 1;
          this._phaseElapsedMs = overflowMs;
          this._warningFiredForPhase = false;
          this._emitPhaseStart(false);
        } else {
          this._phaseElapsedMs = currentDurationMs;
          this._completeWorkout();
          return;
        }
      } else {
        // Check 10-second warning threshold for current phase.
        const remainingMs = currentDurationMs - this._phaseElapsedMs;
        if (
          !this._warningFiredForPhase &&
          currentPhase.durationSec >= MIN_PHASE_DURATION_FOR_WARNING_SEC &&
          remainingMs <= WARNING_LEAD_SEC * 1000 &&
          remainingMs > 0
        ) {
          this._warningFiredForPhase = true;
          this.dispatchEvent(
            new CustomEvent('phaseWarning', {
              detail: {
                secondsRemaining: WARNING_LEAD_SEC,
                phase: currentPhase,
                nextPhase: phases[this._phaseIndex + 1] ?? null,
              },
            })
          );
        }
        break;
      }
    }

    this._emitTick(false);
  }

  _completeWorkout() {
    this._stopInterval();
    this._status = WORKOUT_STATUS.COMPLETED;
    this._lastTickMs = null;
    this._emitStateChange();
    this.dispatchEvent(
      new CustomEvent('workoutComplete', {
        detail: {
          totalElapsedSec: Math.floor(this._totalElapsedMs / 1000),
          workout: this._workout,
        },
      })
    );
    this._emitTick(true);
  }

  _emitPhaseStart(isWorkoutStart) {
    const phases = this._workout?.phases ?? [];
    const phase = phases[this._phaseIndex] ?? null;
    if (!phase) return;
    this.dispatchEvent(
      new CustomEvent('phaseStart', {
        detail: {
          phase,
          phaseIndex: this._phaseIndex,
          nextPhase: phases[this._phaseIndex + 1] ?? null,
          isWorkoutStart,
        },
      })
    );
  }

  _emitStateChange() {
    this.dispatchEvent(
      new CustomEvent('stateChange', {
        detail: { status: this._status },
      })
    );
  }

  _emitTick(force) {
    const snap = this.getSnapshot();
    if (
      !force &&
      snap.totalElapsedSec === this._lastEmittedTotalSec &&
      snap.phaseRemainingSec === this._lastEmittedRemSec
    ) {
      return;
    }
    this._lastEmittedTotalSec = snap.totalElapsedSec;
    this._lastEmittedRemSec = snap.phaseRemainingSec;
    this.dispatchEvent(new CustomEvent('tick', { detail: snap }));
  }
}
