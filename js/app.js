/**
 * app.js — Main UI bindings and module orchestrator for Virtual Run Dashboard.
 *
 * Coordinates:
 * - storage.js        (workouts & settings persistence)
 * - workout-engine.js (drift-free timer & phase transitions)
 * - ble.js            (Garmin Forerunner 945 Virtual Run Web BLE)
 * - simulator.js      (phase-aware Demo Mode)
 * - notifications.js  (iOS-unlocked speech, Web Audio chimes, visual flashes)
 *
 * Extension hooks exposed on `window.__VRD__`:
 * - `onTelemetry(fn)` -> subscribe to live/demo TelemetrySample stream (e.g., live charts, FIT/TCX/CSV recorder, HR drift tracker)
 * - `engine`, `ble`, `simulator`, `notifications`
 */

import {
  PHASE_COLORS,
  PHASE_PRESETS,
  deleteRunRecord,
  deleteWorkout,
  generateWorkoutId,
  loadActiveWorkoutId,
  loadCompletedWorkouts,
  loadRunHistory,
  loadSettings,
  loadWorkouts,
  mergeCompletedWorkouts,
  mergeSheetWorkouts,
  normalizeWorkoutKey,
  resetDefaultWorkouts,
  saveActiveWorkoutId,
  saveSettings,
  setWorkoutCompleted,
  toPortableWorkoutJson,
  upsertRunRecord,
  upsertWorkout,
  validateWorkout,
} from './storage.js?v=9';
import { WORKOUT_STATUS, WorkoutEngine, formatClock, getTotalDurationSec } from './workout-engine.js?v=9';
import { BleManager, formatPaceMinPerMile } from './ble.js?v=9';
import { TelemetrySimulator } from './simulator.js?v=9';
import { NotificationManager } from './notifications.js?v=9';
import { SessionLogger, formatRunForGeminiMarkdown } from './session-logger.js?v=9';
import { fetchPlanFromSheet, pingSheet, pushRunToSheet } from './sheets-sync.js?v=9';

// =========================================================================
// App State & Core Services
// =========================================================================

let workouts = loadWorkouts();
let runHistory = loadRunHistory();
let completedWorkouts = loadCompletedWorkouts();
let activeWorkoutId = loadActiveWorkoutId(workouts);
let settings = loadSettings();
let draftWorkout = null;
let activeSummaryRun = null;
let pendingAutoAdvanceId = null;
let demoModeEnabled = false;
let latestTelemetry = { hr: null, paceSecPerMile: null, speedMps: null, cadence: null, source: null };
let wakeLockSentinel = null;
let wakeLockWanted = false;
let flashTimerId = null;
let toastTimerId = null;

// Watch-motion auto start/pause tracker (used only when settings.autoMotionPause is ON)
const motionState = {
  movingSinceMs: null,
  stoppedSinceMs: null,
  autoPaused: false,
  lastRscAtMs: null,
};

const telemetrySubscribers = new Set();

const engine = new WorkoutEngine(getWorkoutById(activeWorkoutId));
const ble = new BleManager();
const simulator = new TelemetrySimulator();
const notifications = new NotificationManager(settings);
const sessionLogger = new SessionLogger();

// =========================================================================
// DOM References
// =========================================================================

const dom = {
  tabRun: document.getElementById('tab-run'),
  tabWorkouts: document.getElementById('tab-workouts'),
  viewDashboard: document.getElementById('view-dashboard'),
  viewBuilder: document.getElementById('view-builder'),

  // Connection & Demo
  bleStatusBadge: document.getElementById('ble-status-badge'),
  bleStatusText: document.getElementById('ble-status-text'),
  btnBleConnect: document.getElementById('btn-ble-connect'),
  btnBleReconnect: document.getElementById('btn-ble-reconnect'),
  toggleDemo: document.getElementById('toggle-demo'),

  // Phase Banner
  phaseBanner: document.getElementById('phase-banner'),
  selectWorkout: document.getElementById('select-workout'),
  phaseStepBadge: document.getElementById('phase-step-badge'),
  phaseName: document.getElementById('phase-name'),
  phaseNext: document.getElementById('phase-next'),
  phaseSegments: document.getElementById('phase-segments'),
  workoutProgressFill: document.getElementById('workout-progress-fill'),
  phaseFlashOverlay: document.getElementById('phase-flash-overlay'),
  phaseFlashText: document.getElementById('phase-flash-text'),

  // Timers & Metrics
  timerPhaseRemaining: document.getElementById('timer-phase-remaining'),
  timerPhaseSub: document.getElementById('timer-phase-sub'),
  timerTotalElapsed: document.getElementById('timer-total-elapsed'),
  timerTotalPlanned: document.getElementById('timer-total-planned'),
  cardHr: document.getElementById('card-hr'),
  hrPulseIcon: document.getElementById('hr-pulse-icon'),
  hrZonePill: document.getElementById('hr-zone-pill'),
  metricHr: document.getElementById('metric-hr'),
  hrZoneFeedback: document.getElementById('hr-zone-feedback'),
  metricPace: document.getElementById('metric-pace'),
  metricSpeedSub: document.getElementById('metric-speed-sub'),
  metricCadence: document.getElementById('metric-cadence'),

  // Controls
  btnStartPause: document.getElementById('btn-start-pause'),
  btnSkip: document.getElementById('btn-skip'),
  btnReset: document.getElementById('btn-reset'),
  btnWakeLock: document.getElementById('btn-wake-lock'),
  btnMuteQuick: document.getElementById('btn-mute-quick'),

  // Workout Builder & Run History
  workoutList: document.getElementById('workout-list'),
  btnSyncPlan: document.getElementById('btn-sync-plan'),
  btnNewWorkout: document.getElementById('btn-new-workout'),
  btnResetDefaults: document.getElementById('btn-reset-defaults'),
  historySummary: document.getElementById('history-summary'),
  btnRetrySync: document.getElementById('btn-retry-sync'),
  runHistoryList: document.getElementById('run-history-list'),
  builderHeading: document.getElementById('builder-heading'),
  builderSummary: document.getElementById('builder-summary'),
  workoutEditorForm: document.getElementById('workout-editor-form'),
  builderName: document.getElementById('builder-name'),
  presetChips: document.getElementById('preset-chips'),
  builderPhases: document.getElementById('builder-phases'),
  builderError: document.getElementById('builder-error'),
  btnSaveWorkout: document.getElementById('btn-save-workout'),
  btnSaveAndLoad: document.getElementById('btn-save-and-load'),
  builderJsonText: document.getElementById('builder-json-text'),
  btnApplyJson: document.getElementById('btn-apply-json'),
  btnCopyJson: document.getElementById('btn-copy-json'),

  // Settings Modal & Toast
  btnOpenSettings: document.getElementById('btn-open-settings'),
  btnCloseSettings: document.getElementById('btn-close-settings'),
  modalSettings: document.getElementById('modal-settings'),
  settingVoice: document.getElementById('setting-voice'),
  settingChime: document.getElementById('setting-chime'),
  settingWarning10: document.getElementById('setting-warning10'),
  settingBleScan: document.getElementById('setting-ble-scan'),
  settingSheetsUrl: document.getElementById('setting-sheets-url'),
  settingSheetsToken: document.getElementById('setting-sheets-token'),
  settingAutoSync: document.getElementById('setting-auto-sync'),
  settingLogDemo: document.getElementById('setting-log-demo'),
  settingHideCompleted: document.getElementById('setting-hide-completed'),
  settingAutoMotion: document.getElementById('setting-auto-motion'),
  btnTestSheets: document.getElementById('btn-test-sheets'),
  btnSendTestRun: document.getElementById('btn-send-test-run'),
  sheetsStatusNote: document.getElementById('sheets-status-note'),
  btnTestAudio: document.getElementById('btn-test-audio'),
  bleDebugLog: document.getElementById('ble-debug-log'),
  btnClearCache: document.getElementById('btn-clear-cache'),

  // Post-Run Summary Modal
  modalRunSummary: document.getElementById('modal-run-summary'),
  runSummaryTitle: document.getElementById('run-summary-title'),
  runSummarySubtitle: document.getElementById('run-summary-subtitle'),
  btnCloseRunSummary: document.getElementById('btn-close-run-summary'),
  runSyncStatus: document.getElementById('run-sync-status'),
  runSummaryStats: document.getElementById('run-summary-stats'),
  runSummarySegments: document.getElementById('run-summary-segments'),
  rpeChips: document.getElementById('rpe-chips'),
  runSummaryNotes: document.getElementById('run-summary-notes'),
  btnSyncRunNow: document.getElementById('btn-sync-run-now'),
  btnCopyRunGemini: document.getElementById('btn-copy-run-gemini'),
  toast: document.getElementById('toast'),
};

// =========================================================================
// Helpers
// =========================================================================

function getWorkoutById(id) {
  return workouts.find((w) => w.id === id) || workouts[0] || null;
}

function getCompletedDate(workout) {
  if (!workout) return null;
  return completedWorkouts[normalizeWorkoutKey(workout.name)] || null;
}

function isWorkoutCompleted(workout) {
  return Boolean(getCompletedDate(workout));
}

function findNextUncompletedWorkout(afterWorkoutId = null) {
  if (!workouts.length) return null;
  const startIdx = afterWorkoutId ? workouts.findIndex((w) => w.id === afterWorkoutId) : -1;
  // Prefer the next uncompleted workout in weekly order after the just-completed one
  if (startIdx >= 0) {
    for (let i = startIdx + 1; i < workouts.length; i++) {
      if (!isWorkoutCompleted(workouts[i])) return workouts[i];
    }
  }
  return workouts.find((w) => !isWorkoutCompleted(w)) || null;
}

function cloneWorkout(workout) {
  return JSON.parse(JSON.stringify(workout));
}

function showToast(message, durationMs = 2600) {
  if (!message) return;
  dom.toast.textContent = message;
  dom.toast.classList.remove('hidden');
  clearTimeout(toastTimerId);
  toastTimerId = setTimeout(() => {
    dom.toast.classList.add('hidden');
  }, durationMs);
}

function formatError(err) {
  if (!err) return 'Unknown error';
  if (typeof err === 'string') return err;
  if (err.name && err.message) return `${err.name}: ${err.message}`;
  if (err.message) return String(err.message);
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

const appLogs = [];
function appendBleLog(line) {
  const time = new Date().toLocaleTimeString([], { hour12: false });
  appLogs.push(`[${time}] ${line}`);
  if (appLogs.length > 30) appLogs.shift();
  if (dom.bleDebugLog) {
    dom.bleDebugLog.textContent = appLogs.join('\n');
  }
}

function evaluateHrZone(hr, targetMin, targetMax) {
  if (targetMin === null && targetMax === null) {
    return { zone: 'none', pill: 'No HR Target', feedback: hr ? 'Free effort phase' : 'Waiting for HR...' };
  }

  const rangeText =
    targetMin !== null && targetMax !== null
      ? `${targetMin}–${targetMax} bpm`
      : targetMin !== null
        ? `≥ ${targetMin} bpm`
        : `≤ ${targetMax} bpm`;

  if (hr === null || hr === undefined) {
    return { zone: 'none', pill: `Target ${rangeText}`, feedback: 'Connect watch or enable Demo Mode' };
  }

  if (targetMin !== null && hr < targetMin) {
    return {
      zone: 'low',
      pill: `Target ${rangeText}`,
      feedback: `▲ BELOW TARGET (${targetMin - hr} bpm under)`,
    };
  }
  if (targetMax !== null && hr > targetMax) {
    return {
      zone: 'high',
      pill: `Target ${rangeText}`,
      feedback: `▼ ABOVE TARGET (${hr - targetMax} bpm over)`,
    };
  }
  return {
    zone: 'in',
    pill: `Target ${rangeText}`,
    feedback: '✓ IN TARGET ZONE',
  };
}

// =========================================================================
// View Switching & Settings
// =========================================================================

function switchView(viewName) {
  const isRun = viewName === 'run';
  document.body.classList.toggle('view-run', isRun);
  document.body.classList.toggle('view-builder', !isRun);
  dom.tabRun.classList.toggle('is-active', isRun);
  dom.tabRun.setAttribute('aria-selected', String(isRun));
  dom.tabWorkouts.classList.toggle('is-active', !isRun);
  dom.tabWorkouts.setAttribute('aria-selected', String(!isRun));

  dom.viewDashboard.hidden = !isRun;
  dom.viewDashboard.classList.toggle('is-active', isRun);
  dom.viewBuilder.hidden = isRun;
  dom.viewBuilder.classList.toggle('is-active', !isRun);
  window.scrollTo({ top: 0, behavior: 'instant' });

  if (!isRun) {
    renderWorkoutList();
    renderRunHistory();
    if (!draftWorkout) {
      loadDraftIntoEditor(getWorkoutById(activeWorkoutId));
    }
  }
}

function syncSettingsUI() {
  dom.settingVoice.checked = settings.voiceEnabled;
  dom.settingChime.checked = settings.chimeEnabled;
  dom.settingWarning10.checked = settings.warning10sEnabled;
  if (dom.settingBleScan) {
    dom.settingBleScan.value = settings.bleScanMode || 'garmin';
  }
  if (dom.settingSheetsUrl) dom.settingSheetsUrl.value = settings.sheetsUrl || '';
  if (dom.settingSheetsToken) dom.settingSheetsToken.value = settings.sheetsToken || '';
  if (dom.settingAutoSync) dom.settingAutoSync.checked = Boolean(settings.autoSyncRuns);
  if (dom.settingLogDemo) dom.settingLogDemo.checked = Boolean(settings.logDemoRuns);
  if (dom.settingHideCompleted) {
    dom.settingHideCompleted.checked = Boolean(settings.hideCompletedWorkouts);
  }
  if (dom.settingAutoMotion) {
    dom.settingAutoMotion.checked = Boolean(settings.autoMotionPause);
  }

  const anyAudioOn = settings.voiceEnabled || settings.chimeEnabled;
  dom.btnMuteQuick.textContent = anyAudioOn ? 'Audio: On' : 'Audio: Mute';
  dom.btnMuteQuick.classList.toggle('is-active', anyAudioOn);
  dom.btnMuteQuick.setAttribute('aria-pressed', String(anyAudioOn));
}

function updateAppSettings(partial) {
  settings = saveSettings(partial);
  notifications.updateSettings(settings);
  syncSettingsUI();
}

// =========================================================================
// Screen Wake Lock (graceful fallback for iOS WKWebView / Bluefy)
// =========================================================================

function isWakeLockSupported() {
  return typeof navigator !== 'undefined' && 'wakeLock' in navigator;
}

function updateWakeLockButton() {
  if (!isWakeLockSupported()) {
    dom.btnWakeLock.textContent = 'Wake: N/A';
    dom.btnWakeLock.classList.remove('is-active');
    dom.btnWakeLock.setAttribute('aria-pressed', 'false');
    dom.btnWakeLock.title = 'Screen Wake Lock is not supported in this browser; adjust iOS Auto-Lock.';
    return;
  }

  const active = Boolean(wakeLockSentinel);
  dom.btnWakeLock.textContent = active ? 'Wake: On' : 'Wake: Off';
  dom.btnWakeLock.classList.toggle('is-active', active);
  dom.btnWakeLock.setAttribute('aria-pressed', String(active));
}

async function requestWakeLock(silent = false) {
  if (!isWakeLockSupported()) {
    if (!silent) {
      showToast('Wake Lock unavailable here — set iOS Auto-Lock to Never for long runs.');
    }
    updateWakeLockButton();
    return false;
  }

  try {
    wakeLockSentinel = await navigator.wakeLock.request('screen');
    wakeLockWanted = true;
    wakeLockSentinel.addEventListener('release', () => {
      wakeLockSentinel = null;
      updateWakeLockButton();
    });
    updateWakeLockButton();
    if (!silent) showToast('Screen Wake Lock enabled.');
    return true;
  } catch {
    wakeLockSentinel = null;
    updateWakeLockButton();
    if (!silent) showToast('Could not enable Screen Wake Lock.');
    return false;
  }
}

async function releaseWakeLock() {
  wakeLockWanted = false;
  if (wakeLockSentinel) {
    try {
      await wakeLockSentinel.release();
    } catch {
      // Ignore release errors.
    }
    wakeLockSentinel = null;
  }
  updateWakeLockButton();
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && wakeLockWanted && !wakeLockSentinel) {
    requestWakeLock(true);
  }
});

// =========================================================================
// BLE + Demo Mode Orchestration
// =========================================================================

function renderConnectionState(bleDetail = null) {
  if (demoModeEnabled) {
    dom.bleStatusBadge.dataset.state = 'demo';
    dom.bleStatusText.textContent = 'Demo Mode';
    dom.btnBleConnect.textContent = 'Connect';
    dom.btnBleReconnect.classList.add('hidden');
    return;
  }

  const status = bleDetail?.status ?? ble.status;
  const deviceName = bleDetail?.deviceName ?? ble.deviceName;
  const canReconnect = bleDetail?.canReconnect ?? ble.canReconnect;

  dom.bleStatusBadge.dataset.state = status;

  if (status === 'connected') {
    dom.bleStatusText.textContent = deviceName;
    dom.btnBleConnect.textContent = 'Disconnect';
    dom.btnBleReconnect.classList.add('hidden');
  } else if (status === 'connecting') {
    dom.bleStatusText.textContent = 'Connecting...';
    dom.btnBleConnect.textContent = 'Connecting...';
    dom.btnBleReconnect.classList.add('hidden');
  } else if (status === 'reconnecting') {
    dom.bleStatusText.textContent = 'Reconnecting...';
    dom.btnBleConnect.textContent = 'Connect';
    dom.btnBleReconnect.classList.add('hidden');
  } else if (status === 'error') {
    dom.bleStatusText.textContent = BleManager.isSupported() ? 'BLE Error' : 'No Web BLE';
    dom.btnBleConnect.textContent = 'Connect';
    dom.btnBleReconnect.classList.toggle('hidden', !canReconnect);
  } else {
    dom.bleStatusText.textContent = 'Disconnected';
    dom.btnBleConnect.textContent = 'Connect';
    dom.btnBleReconnect.classList.toggle('hidden', !canReconnect);
  }
}

function clearTelemetryDisplay() {
  latestTelemetry = { hr: null, paceSecPerMile: null, speedMps: null, cadence: null, source: null };
  renderTelemetry();
}

function handleIncomingTelemetry(sample) {
  if (demoModeEnabled && sample.source !== 'sim') return;
  if (!demoModeEnabled && sample.source !== 'ble') return;

  latestTelemetry = sample;
  if (engine.status === WORKOUT_STATUS.RUNNING) {
    sessionLogger.recordTelemetry(sample, engine.getSnapshot());
  }
  if (sample.source === 'ble') {
    handleWatchMotionAutomation(sample);
  }
  renderTelemetry();

  for (const subscriber of telemetrySubscribers) {
    try {
      subscriber(sample);
    } catch {
      // Keep external plugin subscribers isolated.
    }
  }
}

function resetMotionState() {
  motionState.movingSinceMs = null;
  motionState.stoppedSinceMs = null;
  motionState.autoPaused = false;
  motionState.lastRscAtMs = null;
}

function handleWatchMotionAutomation(sample) {
  if (!settings.autoMotionPause || demoModeEnabled || ble.status !== 'connected') return;
  if (sample.speedMps === null && sample.cadence === null) return;

  const now = sample.timestamp || Date.now();
  motionState.lastRscAtMs = now;

  const isMoving =
    (sample.speedMps !== null && sample.speedMps >= 1.2) ||
    (sample.cadence !== null && sample.cadence >= 120);
  const isStopped =
    (sample.speedMps === null || sample.speedMps < 0.4) &&
    (sample.cadence === null || sample.cadence < 60);

  if (isMoving) {
    motionState.stoppedSinceMs = null;
    if (motionState.movingSinceMs === null) motionState.movingSinceMs = now;
    const movingForMs = now - motionState.movingSinceMs;

    if (engine.status === WORKOUT_STATUS.IDLE && movingForMs >= 3000) {
      if (settings.wakeLockPreferred && isWakeLockSupported() && !wakeLockSentinel) {
        requestWakeLock(true);
      }
      sessionLogger.startSession(engine.workout, 'ble');
      engine.start();
      motionState.autoPaused = false;
      showToast('Auto-started from watch motion.');
    } else if (
      engine.status === WORKOUT_STATUS.PAUSED &&
      motionState.autoPaused &&
      movingForMs >= 2000
    ) {
      motionState.autoPaused = false;
      engine.resume();
      showToast('Auto-resumed from watch motion.');
    }
  } else if (isStopped) {
    motionState.movingSinceMs = null;
    if (motionState.stoppedSinceMs === null) motionState.stoppedSinceMs = now;
    const stoppedForMs = now - motionState.stoppedSinceMs;

    if (engine.status === WORKOUT_STATUS.RUNNING && stoppedForMs >= 5000) {
      motionState.autoPaused = true;
      engine.pause();
      showToast('Auto-paused (watch stopped).');
    }
  }
}

function renderTelemetry() {
  const snap = engine.getSnapshot();
  const phase = snap.phase;
  const { hr, paceSecPerMile, speedMps, cadence } = latestTelemetry;

  // Heart Rate & Target Zone Highlight
  dom.metricHr.textContent = hr !== null && hr !== undefined ? String(hr) : '--';
  dom.hrPulseIcon.classList.toggle('is-beating', hr !== null && hr !== undefined);

  const hrEval = evaluateHrZone(
    hr,
    phase ? phase.targetHrMin : null,
    phase ? phase.targetHrMax : null
  );
  dom.cardHr.dataset.hrZone = hrEval.zone;
  dom.hrZonePill.textContent = hrEval.pill;
  dom.hrZoneFeedback.textContent = hrEval.feedback;

  // Pace (min/mi) + live distance readout when running
  dom.metricPace.textContent = formatPaceMinPerMile(paceSecPerMile);
  const liveDist = sessionLogger.isActive ? sessionLogger.liveDistanceMi : 0;
  const distSuffix = liveDist > 0 ? ` • ${liveDist.toFixed(2)} mi` : '';

  if (speedMps !== null && speedMps !== undefined && speedMps >= 0.4) {
    const mph = (speedMps * 2.236936).toFixed(1);
    dom.metricSpeedSub.textContent = `${mph} mph${distSuffix}`;
  } else if (liveDist > 0) {
    dom.metricSpeedSub.textContent = `${liveDist.toFixed(2)} mi`;
  } else if (demoModeEnabled) {
    dom.metricSpeedSub.textContent = 'Simulated';
  } else if (ble.status === 'connected' && !ble.hasRsc) {
    dom.metricSpeedSub.textContent = 'HR-only sensor';
  } else {
    dom.metricSpeedSub.textContent = 'RSC 0x1814';
  }

  // Cadence (spm)
  dom.metricCadence.textContent =
    cadence !== null && cadence !== undefined && cadence > 0 ? String(cadence) : '--';
}

function setDemoMode(enabled) {
  demoModeEnabled = Boolean(enabled);
  dom.toggleDemo.checked = demoModeEnabled;

  if (demoModeEnabled) {
    if (ble.status === 'connected') {
      ble.disconnect();
    }
    const snap = engine.getSnapshot();
    simulator.start(snap.phase);
    showToast('Demo Mode enabled — streaming simulated watch data.');
  } else {
    simulator.stop();
    clearTelemetryDisplay();
    showToast('Demo Mode disabled.');
  }
  renderConnectionState();
}

// =========================================================================
// Dashboard Rendering (Workout State & Visual Flashes)
// =========================================================================

function populateWorkoutSelector() {
  dom.selectWorkout.innerHTML = '';

  const uncompleted = workouts.filter((w) => !isWorkoutCompleted(w));
  const completed = workouts.filter((w) => isWorkoutCompleted(w));

  let visibleList;
  if (settings.hideCompletedWorkouts && uncompleted.length > 0) {
    visibleList = [...uncompleted];
    // Always keep currently active workout selectable if user explicitly loaded a completed one
    const activeObj = getWorkoutById(activeWorkoutId);
    if (activeObj && !visibleList.some((w) => w.id === activeObj.id)) {
      visibleList.push(activeObj);
    }
  } else {
    visibleList = [...uncompleted, ...completed];
  }

  for (const w of visibleList) {
    const opt = document.createElement('option');
    opt.value = w.id;
    const prefix = isWorkoutCompleted(w) ? '✓ ' : '';
    opt.textContent = `${prefix}${w.name} (${formatClock(getTotalDurationSec(w))})`;
    if (w.id === activeWorkoutId) opt.selected = true;
    dom.selectWorkout.appendChild(opt);
  }
}

function renderPhaseSegments(snap) {
  const phases = snap.workout?.phases ?? [];
  const totalSec = Math.max(1, snap.totalDurationSec);

  dom.phaseSegments.innerHTML = '';
  phases.forEach((p, idx) => {
    const seg = document.createElement('div');
    seg.className = 'phase-segment';
    if (snap.status === WORKOUT_STATUS.COMPLETED || idx < snap.phaseIndex) {
      seg.classList.add('is-done');
    } else if (idx === snap.phaseIndex) {
      seg.classList.add('is-current');
    }
    seg.style.flexGrow = String(Math.max(1, p.durationSec));
    seg.style.flexBasis = `${(p.durationSec / totalSec) * 100}%`;
    seg.style.backgroundColor = p.color || '#0284c7';
    seg.title = `${p.label} (${formatClock(p.durationSec)})`;
    dom.phaseSegments.appendChild(seg);
  });
}

function renderWorkoutSnapshot(snap) {
  const phase = snap.phase;
  const isCompleted = snap.status === WORKOUT_STATUS.COMPLETED;

  // Phase Banner color & labels
  const bannerColor = isCompleted ? '#059669' : phase?.color || '#0284c7';
  dom.phaseBanner.style.setProperty('--phase-color', bannerColor);

  dom.phaseStepBadge.textContent = isCompleted
    ? 'Complete'
    : `Phase ${snap.phaseIndex + 1} / ${snap.phaseCount}`;

  dom.phaseName.textContent = isCompleted ? 'Workout Complete' : phase?.label || 'No Workout';

  if (isCompleted) {
    dom.phaseNext.textContent = `Finished in ${formatClock(snap.totalElapsedSec)}`;
  } else if (snap.nextPhase) {
    dom.phaseNext.textContent = `Next: ${snap.nextPhase.label} • ${formatClock(snap.nextPhase.durationSec)}`;
  } else {
    dom.phaseNext.textContent = 'Final phase';
  }

  // Progress bar & segments
  dom.workoutProgressFill.style.width = `${snap.workoutProgressPct.toFixed(1)}%`;
  renderPhaseSegments(snap);

  // Timers
  dom.timerPhaseRemaining.textContent = formatClock(snap.phaseRemainingSec);
  dom.timerTotalElapsed.textContent = formatClock(snap.totalElapsedSec);
  dom.timerTotalPlanned.textContent = `of ${formatClock(snap.totalDurationSec)}`;

  if (snap.status === WORKOUT_STATUS.RUNNING) {
    dom.timerPhaseSub.textContent = 'Running';
  } else if (snap.status === WORKOUT_STATUS.PAUSED) {
    dom.timerPhaseSub.textContent = 'Paused';
  } else if (isCompleted) {
    dom.timerPhaseSub.textContent = 'Great run!';
  } else {
    dom.timerPhaseSub.textContent = 'Ready to start';
  }

  // Primary Start/Pause button state
  if (snap.status === WORKOUT_STATUS.RUNNING) {
    dom.btnStartPause.textContent = 'Pause';
    dom.btnStartPause.classList.add('is-running');
  } else if (snap.status === WORKOUT_STATUS.PAUSED) {
    dom.btnStartPause.textContent = 'Resume';
    dom.btnStartPause.classList.remove('is-running');
  } else if (isCompleted) {
    dom.btnStartPause.textContent = 'Restart Workout';
    dom.btnStartPause.classList.remove('is-running');
  } else {
    dom.btnStartPause.textContent = 'Start Workout';
    dom.btnStartPause.classList.remove('is-running');
  }

  dom.btnSkip.disabled = isCompleted || snap.phaseCount === 0;
  dom.selectWorkout.disabled = snap.status === WORKOUT_STATUS.RUNNING;

  // Keep simulator synced with current phase context
  simulator.setPhaseContext(phase);

  // Refresh HR zone feedback against current phase target HR
  renderTelemetry();
}

function triggerVisualBannerFlash(cue) {
  dom.phaseFlashText.textContent = cue.title || 'NEXT PHASE';
  dom.phaseBanner.classList.remove('is-flashing');
  // Force reflow so rapid consecutive phase transitions always re-trigger animation.
  void dom.phaseBanner.offsetWidth;
  dom.phaseBanner.classList.add('is-flashing');
  dom.phaseFlashOverlay.classList.add('is-visible');

  clearTimeout(flashTimerId);
  flashTimerId = setTimeout(() => {
    dom.phaseFlashOverlay.classList.remove('is-visible');
    dom.phaseBanner.classList.remove('is-flashing');
  }, 1500);
}

// =========================================================================
// Workout Builder View
// =========================================================================

function renderWorkoutList() {
  dom.workoutList.innerHTML = '';

  for (const w of workouts) {
    const totalSec = getTotalDurationSec(w);
    const isActive = w.id === activeWorkoutId;
    const doneDate = getCompletedDate(w);

    const card = document.createElement('div');
    card.className = `workout-item${isActive ? ' is-selected' : ''}${doneDate ? ' is-completed' : ''}`;

    const top = document.createElement('div');
    top.className = 'workout-item-top';

    const info = document.createElement('div');
    const nameEl = document.createElement('div');
    nameEl.className = 'workout-item-name';
    nameEl.textContent = w.name + (isActive ? ' (Active)' : '');
    if (w.origin === 'sheet') {
      const tag = document.createElement('span');
      tag.className = 'origin-badge';
      tag.textContent = 'Sheet';
      nameEl.appendChild(tag);
    }
    if (doneDate) {
      const doneTag = document.createElement('span');
      doneTag.className = 'done-badge';
      doneTag.textContent = `✓ Done (${doneDate})`;
      nameEl.appendChild(doneTag);
    }

    const metaEl = document.createElement('div');
    metaEl.className = 'workout-item-meta';
    metaEl.textContent = `${w.phases.length} phase${w.phases.length === 1 ? '' : 's'} • ${formatClock(totalSec)}`;

    info.append(nameEl, metaEl);
    top.appendChild(info);

    const miniBar = document.createElement('div');
    miniBar.className = 'workout-mini-bar';
    for (const p of w.phases) {
      const seg = document.createElement('div');
      seg.style.flexGrow = String(Math.max(1, p.durationSec));
      seg.style.backgroundColor = p.color;
      miniBar.appendChild(seg);
    }

    const actions = document.createElement('div');
    actions.className = 'workout-item-actions';

    const btnUse = document.createElement('button');
    btnUse.type = 'button';
    btnUse.className = 'btn btn-sm btn-primary';
    btnUse.textContent = 'Load';
    btnUse.addEventListener('click', () => {
      selectActiveWorkout(w.id);
      switchView('run');
      showToast(`Loaded "${w.name}".`);
    });

    const btnEdit = document.createElement('button');
    btnEdit.type = 'button';
    btnEdit.className = 'btn btn-sm btn-secondary';
    btnEdit.textContent = 'Edit';
    btnEdit.addEventListener('click', () => {
      loadDraftIntoEditor(w);
      dom.builderName.focus();
    });

    const btnDup = document.createElement('button');
    btnDup.type = 'button';
    btnDup.className = 'btn btn-sm btn-ghost';
    btnDup.textContent = 'Duplicate';
    btnDup.addEventListener('click', () => {
      const copy = cloneWorkout(w);
      copy.id = generateWorkoutId();
      copy.name = `${w.name} (Copy)`;
      const res = upsertWorkout(copy);
      workouts = res.workouts;
      populateWorkoutSelector();
      renderWorkoutList();
      loadDraftIntoEditor(res.workout);
      showToast(`Duplicated "${w.name}".`);
    });

    const btnDel = document.createElement('button');
    btnDel.type = 'button';
    btnDel.className = 'btn btn-sm btn-danger';
    btnDel.textContent = 'Delete';
    btnDel.disabled = workouts.length <= 1;
    btnDel.addEventListener('click', () => {
      workouts = deleteWorkout(w.id);
      if (activeWorkoutId === w.id) {
        activeWorkoutId = workouts[0].id;
        saveActiveWorkoutId(activeWorkoutId);
        engine.loadWorkout(getWorkoutById(activeWorkoutId));
      }
      populateWorkoutSelector();
      renderWorkoutList();
      if (draftWorkout?.id === w.id) {
        loadDraftIntoEditor(getWorkoutById(activeWorkoutId));
      }
      showToast(`Deleted "${w.name}".`);
    });

    const btnToggleDone = document.createElement('button');
    btnToggleDone.type = 'button';
    btnToggleDone.className = 'btn btn-sm btn-ghost';
    btnToggleDone.textContent = doneDate ? 'Undo ✓' : 'Mark ✓';
    btnToggleDone.addEventListener('click', () => {
      const nextDone = !doneDate;
      completedWorkouts = setWorkoutCompleted(w.name, nextDone);
      if (nextDone && activeWorkoutId === w.id && settings.hideCompletedWorkouts) {
        const nextW = findNextUncompletedWorkout(w.id);
        if (nextW && engine.status === WORKOUT_STATUS.IDLE) {
          selectActiveWorkout(nextW.id);
        }
      }
      populateWorkoutSelector();
      renderWorkoutList();
      showToast(nextDone ? `Marked "${w.name}" as done.` : `Marked "${w.name}" as upcoming.`);
    });

    actions.append(btnUse, btnToggleDone, btnEdit, btnDup, btnDel);
    card.append(top, miniBar, actions);
    dom.workoutList.appendChild(card);
  }
}

function renderPresetChips() {
  dom.presetChips.innerHTML = '';
  for (const preset of PHASE_PRESETS) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'preset-chip';

    const dot = document.createElement('span');
    dot.className = 'preset-dot';
    dot.style.backgroundColor = preset.color;

    const text = document.createElement('span');
    text.textContent = `+ ${preset.label}`;

    btn.append(dot, text);
    btn.addEventListener('click', () => {
      if (!draftWorkout) return;
      draftWorkout.phases.push({ ...preset });
      renderBuilderPhases();
      syncDraftSummaryAndJson();
    });
    dom.presetChips.appendChild(btn);
  }
}

function loadDraftIntoEditor(workout, isNew = false) {
  if (!workout) {
    draftWorkout = {
      id: generateWorkoutId(),
      name: '',
      phases: [{ ...PHASE_PRESETS[0] }, { ...PHASE_PRESETS[1] }],
    };
    dom.builderHeading.textContent = 'New Workout';
  } else {
    draftWorkout = cloneWorkout(workout);
    dom.builderHeading.textContent = isNew ? 'New Workout' : 'Edit Workout';
  }

  dom.builderName.value = draftWorkout.name;
  hideBuilderError();
  renderBuilderPhases();
  syncDraftSummaryAndJson();
}

function showBuilderError(msg) {
  dom.builderError.textContent = msg;
  dom.builderError.classList.remove('hidden');
}

function hideBuilderError() {
  dom.builderError.textContent = '';
  dom.builderError.classList.add('hidden');
}

function syncDraftSummaryAndJson() {
  if (!draftWorkout) return;
  const totalSec = getTotalDurationSec(draftWorkout);
  const count = draftWorkout.phases.length;
  dom.builderSummary.textContent = `${count} phase${count === 1 ? '' : 's'} • ${formatClock(totalSec)} total`;

  try {
    const portable = {
      name: draftWorkout.name || 'Untitled Workout',
      phases: draftWorkout.phases,
    };
    dom.builderJsonText.value = JSON.stringify(portable, null, 2);
  } catch {
    // Ignore serialization issue while editing.
  }
}

function renderBuilderPhases() {
  dom.builderPhases.innerHTML = '';
  if (!draftWorkout) return;

  draftWorkout.phases.forEach((phase, idx) => {
    const card = document.createElement('div');
    card.className = 'phase-editor-card';
    card.style.setProperty('--card-color', phase.color || '#0284c7');

    // Header row with reorder/duplicate/delete buttons
    const header = document.createElement('div');
    header.className = 'phase-editor-header';

    const tag = document.createElement('span');
    tag.className = 'phase-index-tag';
    tag.textContent = `Phase ${idx + 1}`;

    const ctrls = document.createElement('div');
    ctrls.className = 'phase-card-controls';

    const btnUp = document.createElement('button');
    btnUp.type = 'button';
    btnUp.className = 'mini-btn';
    btnUp.textContent = '↑';
    btnUp.title = 'Move phase up';
    btnUp.disabled = idx === 0;
    btnUp.addEventListener('click', () => {
      [draftWorkout.phases[idx - 1], draftWorkout.phases[idx]] = [
        draftWorkout.phases[idx],
        draftWorkout.phases[idx - 1],
      ];
      renderBuilderPhases();
      syncDraftSummaryAndJson();
    });

    const btnDown = document.createElement('button');
    btnDown.type = 'button';
    btnDown.className = 'mini-btn';
    btnDown.textContent = '↓';
    btnDown.title = 'Move phase down';
    btnDown.disabled = idx === draftWorkout.phases.length - 1;
    btnDown.addEventListener('click', () => {
      [draftWorkout.phases[idx + 1], draftWorkout.phases[idx]] = [
        draftWorkout.phases[idx],
        draftWorkout.phases[idx + 1],
      ];
      renderBuilderPhases();
      syncDraftSummaryAndJson();
    });

    const btnCopy = document.createElement('button');
    btnCopy.type = 'button';
    btnCopy.className = 'mini-btn';
    btnCopy.textContent = '⧉';
    btnCopy.title = 'Duplicate phase';
    btnCopy.addEventListener('click', () => {
      draftWorkout.phases.splice(idx + 1, 0, { ...phase });
      renderBuilderPhases();
      syncDraftSummaryAndJson();
    });

    const btnRemove = document.createElement('button');
    btnRemove.type = 'button';
    btnRemove.className = 'mini-btn mini-btn--danger';
    btnRemove.textContent = '✕';
    btnRemove.title = 'Remove phase';
    btnRemove.disabled = draftWorkout.phases.length <= 1;
    btnRemove.addEventListener('click', () => {
      draftWorkout.phases.splice(idx, 1);
      renderBuilderPhases();
      syncDraftSummaryAndJson();
    });

    ctrls.append(btnUp, btnDown, btnCopy, btnRemove);
    header.append(tag, ctrls);

    // Fields grid
    const grid = document.createElement('div');
    grid.className = 'phase-fields-grid';

    // Label input
    const labelField = document.createElement('div');
    labelField.className = 'mini-field phase-field-full';
    const labelLbl = document.createElement('label');
    labelLbl.textContent = 'Phase Label';
    const labelInput = document.createElement('input');
    labelInput.type = 'text';
    labelInput.className = 'text-input';
    labelInput.value = phase.label;
    labelInput.placeholder = 'e.g. Zone 2 Easy';
    labelInput.addEventListener('input', (e) => {
      phase.label = e.target.value;
      syncDraftSummaryAndJson();
    });
    labelField.append(labelLbl, labelInput);

    // Duration Min / Sec inputs
    const mins = Math.floor(phase.durationSec / 60);
    const secs = phase.durationSec % 60;

    const durField = document.createElement('div');
    durField.className = 'mini-field';
    const durLbl = document.createElement('label');
    durLbl.textContent = 'Duration (Min / Sec)';
    const durPair = document.createElement('div');
    durPair.className = 'duration-pair';

    const minInput = document.createElement('input');
    minInput.type = 'number';
    minInput.className = 'num-input';
    minInput.min = '0';
    minInput.max = '300';
    minInput.value = String(mins);
    minInput.setAttribute('aria-label', `Phase ${idx + 1} minutes`);

    const secInput = document.createElement('input');
    secInput.type = 'number';
    secInput.className = 'num-input';
    secInput.min = '0';
    secInput.max = '59';
    secInput.value = String(secs);
    secInput.setAttribute('aria-label', `Phase ${idx + 1} seconds`);

    const syncDuration = () => {
      const m = Math.max(0, parseInt(minInput.value, 10) || 0);
      const s = Math.max(0, parseInt(secInput.value, 10) || 0);
      phase.durationSec = Math.max(1, m * 60 + s);
      syncDraftSummaryAndJson();
    };
    minInput.addEventListener('input', syncDuration);
    secInput.addEventListener('input', syncDuration);
    durPair.append(minInput, secInput);
    durField.append(durLbl, durPair);

    // Target HR Min / Max
    const hrField = document.createElement('div');
    hrField.className = 'mini-field';
    const hrLbl = document.createElement('label');
    hrLbl.textContent = 'Target HR (Min / Max)';
    const hrPair = document.createElement('div');
    hrPair.className = 'hr-pair';

    const hrMinInput = document.createElement('input');
    hrMinInput.type = 'number';
    hrMinInput.className = 'num-input';
    hrMinInput.placeholder = 'Min';
    hrMinInput.min = '40';
    hrMinInput.max = '240';
    hrMinInput.value = phase.targetHrMin ?? '';
    hrMinInput.setAttribute('aria-label', `Phase ${idx + 1} target HR min`);

    const hrMaxInput = document.createElement('input');
    hrMaxInput.type = 'number';
    hrMaxInput.className = 'num-input';
    hrMaxInput.placeholder = 'Max';
    hrMaxInput.min = '40';
    hrMaxInput.max = '240';
    hrMaxInput.value = phase.targetHrMax ?? '';
    hrMaxInput.setAttribute('aria-label', `Phase ${idx + 1} target HR max`);

    hrMinInput.addEventListener('input', () => {
      phase.targetHrMin = hrMinInput.value.trim() === '' ? null : Number(hrMinInput.value);
      syncDraftSummaryAndJson();
    });
    hrMaxInput.addEventListener('input', () => {
      phase.targetHrMax = hrMaxInput.value.trim() === '' ? null : Number(hrMaxInput.value);
      syncDraftSummaryAndJson();
    });

    hrPair.append(hrMinInput, hrMaxInput);
    hrField.append(hrLbl, hrPair);

    // Color swatches
    const colorField = document.createElement('div');
    colorField.className = 'mini-field phase-field-full';
    const colorLbl = document.createElement('label');
    colorLbl.textContent = 'Banner Color';
    const swatchRow = document.createElement('div');
    swatchRow.className = 'color-swatches';

    const customPicker = document.createElement('input');
    customPicker.type = 'color';
    customPicker.className = 'color-picker-native';
    customPicker.value = phase.color || '#0284c7';
    customPicker.title = 'Custom color';

    const updateCardColor = (hex) => {
      phase.color = hex;
      card.style.setProperty('--card-color', hex);
      customPicker.value = hex;
      swatchRow.querySelectorAll('.swatch-btn').forEach((b) => {
        b.classList.toggle('is-selected', b.dataset.hex === hex);
      });
      syncDraftSummaryAndJson();
    };

    for (const c of PHASE_COLORS) {
      const swatch = document.createElement('button');
      swatch.type = 'button';
      swatch.className = `swatch-btn${phase.color === c.hex ? ' is-selected' : ''}`;
      swatch.style.backgroundColor = c.hex;
      swatch.dataset.hex = c.hex;
      swatch.title = c.name;
      swatch.addEventListener('click', () => updateCardColor(c.hex));
      swatchRow.appendChild(swatch);
    }

    customPicker.addEventListener('input', (e) => updateCardColor(e.target.value));
    swatchRow.appendChild(customPicker);
    colorField.append(colorLbl, swatchRow);

    grid.append(labelField, durField, hrField, colorField);
    card.append(header, grid);
    dom.builderPhases.appendChild(card);
  });
}

function saveDraftWorkout({ loadAndSwitch = false } = {}) {
  if (!draftWorkout) return null;
  draftWorkout.name = dom.builderName.value.trim();

  try {
    const validated = validateWorkout(draftWorkout);
    const res = upsertWorkout(validated);
    workouts = res.workouts;
    draftWorkout = cloneWorkout(res.workout);
    hideBuilderError();
    populateWorkoutSelector();
    renderWorkoutList();
    syncDraftSummaryAndJson();

    if (loadAndSwitch || activeWorkoutId === res.workout.id) {
      selectActiveWorkout(res.workout.id);
    }

    if (loadAndSwitch) {
      switchView('run');
      showToast(`Saved & loaded "${res.workout.name}".`);
    } else {
      showToast(`Saved "${res.workout.name}" to localStorage.`);
    }
    return res.workout;
  } catch (err) {
    showBuilderError(err.message || 'Invalid workout configuration.');
    return null;
  }
}

function selectActiveWorkout(workoutId) {
  const chosen = getWorkoutById(workoutId);
  if (!chosen) return;
  activeWorkoutId = chosen.id;
  saveActiveWorkoutId(activeWorkoutId);
  populateWorkoutSelector();
  sessionLogger.reset();
  engine.loadWorkout(chosen);
}

// =========================================================================
// Run Logging, History & Google Sheets Closed-Loop Sync
// =========================================================================

function setSheetsNote(msg) {
  if (dom.sheetsStatusNote) {
    dom.sheetsStatusNote.textContent = msg || '';
  }
}

function shouldAutoSyncRun(run) {
  if (!settings.sheetsUrl || !settings.autoSyncRuns) return false;
  if (run.source === 'sim' && !settings.logDemoRuns) return false;
  return true;
}

async function syncRunRecordToSheet(run, { silent = false } = {}) {
  if (!settings.sheetsUrl) {
    if (!silent) showToast('Configure your Google Sheets Web App URL in ⚙ Settings first.');
    return false;
  }

  run.syncStatus = 'pending';
  runHistory = upsertRunRecord(run);
  renderRunHistory();
  if (activeSummaryRun?.runId === run.runId) {
    updateRunSummarySyncPill('pending', 'Syncing to Google Sheet...');
  }

  try {
    await pushRunToSheet({
      url: settings.sheetsUrl,
      token: settings.sheetsToken,
      run,
    });
    run.syncStatus = 'synced';
    runHistory = upsertRunRecord(run);
    renderRunHistory();
    if (activeSummaryRun?.runId === run.runId) {
      updateRunSummarySyncPill('synced', 'Synced to Google Sheet (Runs + Segments)');
    }
    if (!silent) showToast('Run & segments synced to Google Sheet!');
    return true;
  } catch (err) {
    run.syncStatus = 'error';
    runHistory = upsertRunRecord(run);
    renderRunHistory();
    const msg = formatError(err);
    if (activeSummaryRun?.runId === run.runId) {
      updateRunSummarySyncPill('error', `Sync queued (${msg})`);
    }
    if (!silent) showToast(`Sync failed (saved locally): ${msg}`, 4200);
    return false;
  }
}

async function retryPendingSyncs({ silent = true } = {}) {
  if (!settings.sheetsUrl) return 0;
  const pending = runHistory.filter((r) => r.syncStatus === 'pending' || r.syncStatus === 'error');
  let syncedCount = 0;
  for (const run of pending) {
    const ok = await syncRunRecordToSheet(run, { silent: true });
    if (ok) syncedCount += 1;
  }
  if (!silent && syncedCount > 0) {
    showToast(`Synced ${syncedCount} pending run${syncedCount === 1 ? '' : 's'} to Google Sheet.`);
  }
  return syncedCount;
}

async function syncPlanFromGoogleSheet({ silent = false } = {}) {
  if (!settings.sheetsUrl) {
    if (!silent) showToast('Add your Google Sheets Web App URL in ⚙ Settings first.');
    return null;
  }

  try {
    setSheetsNote('Syncing Plan tab...');
    const res = await fetchPlanFromSheet({
      url: settings.sheetsUrl,
      token: settings.sheetsToken,
    });
    if (res.workouts.length === 0) {
      setSheetsNote(`Connected to "${res.sheetName}", but the Plan tab has no workouts yet.`);
      if (!silent) showToast('Connected! Plan tab has no workouts yet.');
      return res;
    }

    workouts = mergeSheetWorkouts(res.workouts);
    if (res.completedWorkouts && Object.keys(res.completedWorkouts).length > 0) {
      completedWorkouts = mergeCompletedWorkouts(res.completedWorkouts);
    }

    const currentActive = getWorkoutById(activeWorkoutId);
    const needsNext =
      !currentActive ||
      !workouts.some((w) => w.id === activeWorkoutId) ||
      (settings.hideCompletedWorkouts &&
        isWorkoutCompleted(currentActive) &&
        engine.status === WORKOUT_STATUS.IDLE);

    if (needsNext) {
      const nextUncompleted = findNextUncompletedWorkout();
      activeWorkoutId = (nextUncompleted || workouts[0]).id;
      saveActiveWorkoutId(activeWorkoutId);
    }
    if (engine.status === WORKOUT_STATUS.IDLE) {
      engine.loadWorkout(getWorkoutById(activeWorkoutId));
    }
    populateWorkoutSelector();
    renderWorkoutList();

    const msg = `Synced ${res.workouts.length} workout${res.workouts.length === 1 ? '' : 's'} from "${res.sheetName}".`;
    setSheetsNote(msg);
    if (!silent) showToast(msg);
    return res;
  } catch (err) {
    const msg = formatError(err);
    setSheetsNote(`Plan sync failed: ${msg}`);
    if (!silent) showToast(`Plan sync failed: ${msg}`, 4200);
    return null;
  }
}

function updateRunSummarySyncPill(state, label) {
  if (!dom.runSyncStatus) return;
  dom.runSyncStatus.dataset.state = state;
  dom.runSyncStatus.textContent = label;
}

function openRunSummaryModal(run) {
  if (!run) return;
  activeSummaryRun = run;

  dom.runSummaryTitle.textContent = run.workoutName;
  dom.runSummarySubtitle.textContent = `${run.date} at ${run.startTime} • ${run.source === 'ble' ? 'Garmin BLE' : run.source === 'sim' ? 'Demo Mode' : 'Timer'}`;

  if (run.syncStatus === 'synced') {
    updateRunSummarySyncPill('synced', 'Synced to Google Sheet (Runs + Segments)');
  } else if (run.syncStatus === 'pending') {
    updateRunSummarySyncPill('pending', 'Syncing to Google Sheet...');
  } else if (run.source === 'sim' && !settings.logDemoRuns) {
    updateRunSummarySyncPill('local', 'Demo run — saved locally only');
  } else if (!settings.sheetsUrl) {
    updateRunSummarySyncPill('local', 'Saved locally (configure Sheet URL in ⚙ Settings to auto-sync)');
  } else {
    updateRunSummarySyncPill(run.syncStatus || 'local', 'Saved locally');
  }

  const statItems = [
    { lbl: 'Duration', val: run.durationFmt || '0:00' },
    { lbl: 'Distance', val: run.distanceMi ? `${run.distanceMi} mi` : '--' },
    { lbl: 'Avg / Max HR', val: run.avgHr ? `${run.avgHr}/${run.maxHr ?? '--'}` : '--' },
    { lbl: 'Avg Pace', val: run.avgPace || '--:--' },
    { lbl: 'In Zone', val: run.pctInZone !== null && run.pctInZone !== undefined ? `${run.pctInZone}%` : '—' },
    { lbl: 'HR Drift', val: run.hrDriftPct !== null && run.hrDriftPct !== undefined ? `${run.hrDriftPct}%` : '—' },
  ];
  dom.runSummaryStats.innerHTML = statItems
    .map(
      (s) =>
        `<div class="summary-stat"><div class="summary-stat-val">${s.val}</div><div class="summary-stat-lbl">${s.lbl}</div></div>`
    )
    .join('');

  dom.runSummarySegments.innerHTML = '';
  for (const seg of run.segments || []) {
    const row = document.createElement('div');
    row.className = 'summary-seg-row';
    const left = document.createElement('span');
    left.className = 'summary-seg-name';
    left.textContent = `${seg.phaseIndex}. ${seg.phaseLabel} (${formatClock(seg.actualSec)})`;
    const right = document.createElement('span');
    right.className = 'summary-seg-vals';
    const parts = [];
    if (seg.distanceMi) parts.push(`${seg.distanceMi} mi`);
    if (seg.avgHr) parts.push(`${seg.avgHr} bpm`);
    if (seg.avgPace) parts.push(seg.avgPace);
    if (seg.pctInZone !== null && seg.pctInZone !== undefined) parts.push(`${seg.pctInZone}% Z`);
    right.textContent = parts.join(' • ') || 'No telemetry';
    row.append(left, right);
    dom.runSummarySegments.appendChild(row);
  }

  dom.runSummaryNotes.value = run.notes || '';
  dom.rpeChips.querySelectorAll('.rpe-chip').forEach((btn) => {
    btn.classList.toggle('is-selected', btn.dataset.rpe === run.rpe);
  });

  dom.btnSyncRunNow.textContent = settings.sheetsUrl ? 'Save & Sync to Sheet' : 'Save Note Locally';
  dom.modalRunSummary.classList.remove('hidden');
}

function finalizeAndRecordRun({ totalElapsedSec, autoSync = true, isFullCompletion = false }) {
  const run = sessionLogger.finalizeSession({ totalElapsedSec });
  if (!run) return null;

  runHistory = upsertRunRecord(run);
  pendingAutoAdvanceId = null;

  // Mark workout done on full completion (skipping Demo runs unless logDemoRuns is enabled)
  if (isFullCompletion && (run.source !== 'sim' || settings.logDemoRuns)) {
    completedWorkouts = setWorkoutCompleted(run.workoutName, true, run.date);
    const nextW = findNextUncompletedWorkout(run.workoutId);
    if (nextW && nextW.id !== run.workoutId) {
      pendingAutoAdvanceId = nextW.id;
    }
    populateWorkoutSelector();
    renderWorkoutList();
  }

  renderRunHistory();
  openRunSummaryModal(run);

  if (autoSync && shouldAutoSyncRun(run)) {
    syncRunRecordToSheet(run, { silent: true });
  }
  return run;
}

function closeRunSummaryModal() {
  dom.modalRunSummary.classList.add('hidden');
  if (pendingAutoAdvanceId && engine.status === WORKOUT_STATUS.COMPLETED) {
    const nextW = getWorkoutById(pendingAutoAdvanceId);
    pendingAutoAdvanceId = null;
    if (nextW) {
      selectActiveWorkout(nextW.id);
      showToast(`Next up: ${nextW.name}`);
    }
  }
}

function renderRunHistory() {
  if (!dom.runHistoryList) return;
  dom.runHistoryList.innerHTML = '';

  const pendingCount = runHistory.filter(
    (r) => r.syncStatus === 'pending' || r.syncStatus === 'error'
  ).length;
  if (dom.btnRetrySync) {
    dom.btnRetrySync.classList.toggle('hidden', pendingCount === 0 || !settings.sheetsUrl);
    dom.btnRetrySync.textContent = `Sync Pending (${pendingCount})`;
  }

  if (runHistory.length === 0) {
    dom.runHistoryList.innerHTML =
      '<p class="field-hint">No runs logged yet. Completed runs will appear here with per-segment stats and Google Sheets sync status.</p>';
    return;
  }

  for (const run of runHistory.slice(0, 15)) {
    const item = document.createElement('div');
    item.className = 'history-item';

    const top = document.createElement('div');
    top.className = 'history-item-top';

    const titleWrap = document.createElement('div');
    const name = document.createElement('div');
    name.className = 'workout-item-name';
    name.textContent = run.workoutName;
    const meta = document.createElement('div');
    meta.className = 'workout-item-meta';
    meta.textContent = `${run.date} ${run.startTime} • ${run.durationFmt} • ${run.segments?.length || 0} segs`;
    titleWrap.append(name, meta);

    const pill = document.createElement('span');
    pill.className = 'sync-pill';
    pill.dataset.state = run.syncStatus || 'local';
    pill.textContent =
      run.syncStatus === 'synced'
        ? 'Synced'
        : run.syncStatus === 'pending'
          ? 'Pending'
          : run.syncStatus === 'error'
            ? 'Retry'
            : 'Local';

    top.append(titleWrap, pill);

    const metrics = document.createElement('div');
    metrics.className = 'history-metrics';
    const pieces = [];
    if (run.distanceMi) pieces.push(`${run.distanceMi} mi`);
    pieces.push(
      `HR ${run.avgHr ?? '--'}/${run.maxHr ?? '--'}`,
      `Pace ${run.avgPace || '--:--'}`,
      `Cad ${run.avgCadence ?? '--'}`
    );
    if (run.pctInZone !== null && run.pctInZone !== undefined) pieces.push(`${run.pctInZone}% in zone`);
    if (run.hrDriftPct !== null && run.hrDriftPct !== undefined) pieces.push(`Drift ${run.hrDriftPct}%`);
    metrics.textContent = pieces.join(' • ');

    const actions = document.createElement('div');
    actions.className = 'workout-item-actions';

    const btnOpen = document.createElement('button');
    btnOpen.type = 'button';
    btnOpen.className = 'btn btn-sm btn-secondary';
    btnOpen.textContent = 'Details';
    btnOpen.addEventListener('click', () => openRunSummaryModal(run));

    const btnCopy = document.createElement('button');
    btnCopy.type = 'button';
    btnCopy.className = 'btn btn-sm btn-ghost';
    btnCopy.textContent = 'Copy for Gemini';
    btnCopy.addEventListener('click', async () => {
      try {
        await navigator.clipboard?.writeText(formatRunForGeminiMarkdown(run));
        showToast('Copied Markdown run summary for Gemini.');
      } catch {
        showToast('Could not copy to clipboard.');
      }
    });

    if (settings.sheetsUrl && run.syncStatus !== 'synced') {
      const btnSync = document.createElement('button');
      btnSync.type = 'button';
      btnSync.className = 'btn btn-sm btn-ble';
      btnSync.textContent = 'Sync';
      btnSync.addEventListener('click', () => syncRunRecordToSheet(run, { silent: false }));
      actions.appendChild(btnSync);
    }

    const btnDel = document.createElement('button');
    btnDel.type = 'button';
    btnDel.className = 'btn btn-sm btn-danger';
    btnDel.textContent = 'Delete';
    btnDel.addEventListener('click', () => {
      runHistory = deleteRunRecord(run.runId);
      renderRunHistory();
    });

    actions.append(btnOpen, btnCopy, btnDel);
    item.append(top, metrics, actions);
    dom.runHistoryList.appendChild(item);
  }
}

// =========================================================================
// Event Wiring
// =========================================================================

// Navigation tabs
dom.tabRun.addEventListener('click', () => switchView('run'));
dom.tabWorkouts.addEventListener('click', () => switchView('workouts'));

// Workout dropdown on Dashboard
dom.selectWorkout.addEventListener('change', (e) => {
  selectActiveWorkout(e.target.value);
});

// BLE & Demo controls
dom.btnBleConnect.addEventListener('click', async () => {
  appendBleLog('Connect Watch tapped.');
  // Pre-unlock iOS audio during Connect tap so Auto-Start voice cues work hands-free!
  notifications.unlockAudio();
  if (ble.status === 'connected') {
    resetMotionState();
    await ble.disconnect();
    clearTelemetryDisplay();
    return;
  }
  if (demoModeEnabled) {
    setDemoMode(false);
  }
  try {
    await ble.connect({ scanMode: settings.bleScanMode || 'garmin' });
  } catch (err) {
    const msg = formatError(err);
    appendBleLog(`Connect caught: ${msg}`);
    showToast(msg, 4800);
  }
});

dom.btnBleReconnect.addEventListener('click', async () => {
  appendBleLog('Reconnect tapped.');
  if (demoModeEnabled) setDemoMode(false);
  try {
    await ble.reconnect();
  } catch (err) {
    const msg = formatError(err);
    appendBleLog(`Reconnect caught: ${msg}`);
    showToast(msg, 4500);
  }
});

dom.toggleDemo.addEventListener('change', (e) => {
  setDemoMode(e.target.checked);
});

// Workout Controls (unlock audio synchronously inside Start tap for iOS!)
dom.btnStartPause.addEventListener('click', () => {
  notifications.unlockAudio();
  // Manual pause overrides auto-resume until user resumes manually
  motionState.autoPaused = false;

  if (engine.status === WORKOUT_STATUS.IDLE || engine.status === WORKOUT_STATUS.COMPLETED) {
    if (settings.wakeLockPreferred && isWakeLockSupported() && !wakeLockSentinel) {
      requestWakeLock(true);
    }
    sessionLogger.startSession(engine.workout, demoModeEnabled ? 'sim' : ble.status === 'connected' ? 'ble' : null);
  }
  engine.toggleStartPause();
});

dom.btnSkip.addEventListener('click', () => {
  notifications.unlockAudio();
  engine.skipPhase();
});

dom.btnReset.addEventListener('click', () => {
  resetMotionState();
  const snap = engine.getSnapshot();
  if (sessionLogger.isActive && snap.totalElapsedSec >= 10) {
    finalizeAndRecordRun({ totalElapsedSec: snap.totalElapsedSec, autoSync: false });
  } else {
    sessionLogger.reset();
    showToast('Workout timer reset.');
  }
  engine.reset();
});

dom.btnWakeLock.addEventListener('click', async () => {
  if (wakeLockSentinel) {
    await releaseWakeLock();
    showToast('Screen Wake Lock released.');
  } else {
    await requestWakeLock(false);
  }
});

dom.btnMuteQuick.addEventListener('click', () => {
  const anyOn = settings.voiceEnabled || settings.chimeEnabled;
  if (anyOn) {
    updateAppSettings({ voiceEnabled: false, chimeEnabled: false });
    showToast('Audio cues muted.');
  } else {
    notifications.unlockAudio();
    updateAppSettings({ voiceEnabled: true, chimeEnabled: true });
    showToast('Audio cues enabled.');
  }
});

// Workout Builder & History Events
dom.btnSyncPlan?.addEventListener('click', () => {
  syncPlanFromGoogleSheet({ silent: false });
});

dom.btnRetrySync?.addEventListener('click', () => {
  retryPendingSyncs({ silent: false });
});

dom.btnNewWorkout.addEventListener('click', () => {
  loadDraftIntoEditor(null, true);
  dom.builderName.focus();
});

dom.btnResetDefaults.addEventListener('click', () => {
  workouts = resetDefaultWorkouts();
  activeWorkoutId = workouts[0].id;
  populateWorkoutSelector();
  renderWorkoutList();
  loadDraftIntoEditor(workouts[0]);
  engine.loadWorkout(workouts[0]);
  showToast('Restored default workout templates.');
});

dom.builderName.addEventListener('input', (e) => {
  if (!draftWorkout) return;
  draftWorkout.name = e.target.value;
  syncDraftSummaryAndJson();
});

dom.workoutEditorForm.addEventListener('submit', (e) => {
  e.preventDefault();
  saveDraftWorkout({ loadAndSwitch: false });
});

dom.btnSaveAndLoad.addEventListener('click', () => {
  saveDraftWorkout({ loadAndSwitch: true });
});

dom.btnApplyJson.addEventListener('click', () => {
  try {
    const parsed = JSON.parse(dom.builderJsonText.value);
    const validated = validateWorkout({ ...parsed, id: draftWorkout?.id || generateWorkoutId() });
    draftWorkout = validated;
    dom.builderName.value = validated.name;
    hideBuilderError();
    renderBuilderPhases();
    syncDraftSummaryAndJson();
    showToast('JSON loaded into editor. Tap Save to persist.');
  } catch (err) {
    showBuilderError(`JSON error: ${err.message}`);
  }
});

dom.btnCopyJson.addEventListener('click', async () => {
  try {
    const text = JSON.stringify(toPortableWorkoutJson(draftWorkout), null, 2);
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      showToast('Workout JSON copied to clipboard.');
    }
  } catch {
    showToast('Could not copy JSON — select and copy from the box.');
  }
});

// Settings Modal Events
dom.btnOpenSettings.addEventListener('click', () => {
  dom.modalSettings.classList.remove('hidden');
});

dom.btnCloseSettings.addEventListener('click', () => {
  dom.modalSettings.classList.add('hidden');
});

dom.modalSettings.addEventListener('click', (e) => {
  if (e.target === dom.modalSettings) {
    dom.modalSettings.classList.add('hidden');
  }
});

dom.settingVoice.addEventListener('change', (e) => {
  updateAppSettings({ voiceEnabled: e.target.checked });
});

dom.settingChime.addEventListener('change', (e) => {
  updateAppSettings({ chimeEnabled: e.target.checked });
});

dom.settingWarning10.addEventListener('change', (e) => {
  updateAppSettings({ warning10sEnabled: e.target.checked });
});

dom.settingBleScan?.addEventListener('change', (e) => {
  updateAppSettings({ bleScanMode: e.target.value });
  appendBleLog(`BLE scan filter set to: ${e.target.value}`);
});

dom.settingSheetsUrl?.addEventListener('change', (e) => {
  updateAppSettings({ sheetsUrl: e.target.value.trim() });
  renderRunHistory();
});

dom.settingSheetsToken?.addEventListener('change', (e) => {
  updateAppSettings({ sheetsToken: e.target.value.trim() });
});

dom.settingAutoSync?.addEventListener('change', (e) => {
  updateAppSettings({ autoSyncRuns: e.target.checked });
});

dom.settingLogDemo?.addEventListener('change', (e) => {
  updateAppSettings({ logDemoRuns: e.target.checked });
});

dom.settingHideCompleted?.addEventListener('change', (e) => {
  updateAppSettings({ hideCompletedWorkouts: e.target.checked });
  if (e.target.checked && isWorkoutCompleted(getWorkoutById(activeWorkoutId)) && engine.status === WORKOUT_STATUS.IDLE) {
    const nextW = findNextUncompletedWorkout(activeWorkoutId);
    if (nextW) selectActiveWorkout(nextW.id);
  }
  populateWorkoutSelector();
  renderWorkoutList();
});

dom.settingAutoMotion?.addEventListener('change', (e) => {
  resetMotionState();
  updateAppSettings({ autoMotionPause: e.target.checked });
});

dom.btnTestSheets?.addEventListener('click', async () => {
  updateAppSettings({
    sheetsUrl: dom.settingSheetsUrl.value.trim(),
    sheetsToken: dom.settingSheetsToken.value.trim(),
  });
  try {
    setSheetsNote('Testing connection...');
    const ping = await pingSheet({ url: settings.sheetsUrl, token: settings.sheetsToken });
    setSheetsNote(ping.message || 'Connected! Pulling Plan tab...');
    await syncPlanFromGoogleSheet({ silent: false });
  } catch (err) {
    const msg = formatError(err);
    setSheetsNote(`Error: ${msg}`);
    showToast(msg, 4200);
  }
});

dom.btnSendTestRun?.addEventListener('click', async () => {
  updateAppSettings({
    sheetsUrl: dom.settingSheetsUrl.value.trim(),
    sheetsToken: dom.settingSheetsToken.value.trim(),
  });
  const now = new Date();
  const dateStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  const testRun = {
    runId: `${dateStr}_test-sync`,
    date: dateStr,
    startTime: `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`,
    workoutName: 'Test Sync: Easy + Stride',
    source: 'sim',
    durationSec: 60,
    durationFmt: '1:00',
    distanceMi: 0.14,
    avgHr: 142,
    maxHr: 168,
    avgPace: '8:45',
    avgCadence: 175,
    pctBelowZone: 5,
    pctInZone: 90,
    pctAboveZone: 5,
    hrDriftPct: 1.8,
    rpe: 'Good (5/10)',
    notes: 'Test row from Virtual Run Dashboard',
    segments: [
      {
        phaseIndex: 1,
        phaseLabel: 'Zone 2 Easy',
        plannedSec: 40,
        actualSec: 40,
        targetHrMin: 135,
        targetHrMax: 150,
        avgHr: 140,
        minHr: 133,
        maxHr: 147,
        avgPace: '8:55',
        avgCadence: 173,
        pctBelowZone: 5,
        pctInZone: 95,
        pctAboveZone: 0,
        hrDriftPct: 1.2,
        distanceMi: 0.08,
      },
      {
        phaseIndex: 2,
        phaseLabel: 'Stride 1',
        plannedSec: 20,
        actualSec: 20,
        targetHrMin: null,
        targetHrMax: null,
        avgHr: 162,
        minHr: 148,
        maxHr: 168,
        avgPace: '6:20',
        avgCadence: 190,
        pctBelowZone: null,
        pctInZone: null,
        pctAboveZone: null,
        hrDriftPct: null,
        distanceMi: 0.06,
      },
    ],
  };

  try {
    setSheetsNote('Sending test run...');
    await pushRunToSheet({ url: settings.sheetsUrl, token: settings.sheetsToken, run: testRun });
    setSheetsNote('Test run & 2 segment rows written to Google Sheet!');
    showToast('Test row written to Runs + Segments tabs!');
  } catch (err) {
    const msg = formatError(err);
    setSheetsNote(`Test failed: ${msg}`);
    showToast(msg, 4200);
  }
});

// Post-Run Summary Modal Events
dom.btnCloseRunSummary?.addEventListener('click', () => {
  closeRunSummaryModal();
});

dom.modalRunSummary?.addEventListener('click', (e) => {
  if (e.target === dom.modalRunSummary) {
    closeRunSummaryModal();
  }
});

dom.rpeChips?.addEventListener('click', (e) => {
  const chip = e.target.closest('.rpe-chip');
  if (!chip || !activeSummaryRun) return;
  const val = chip.dataset.rpe;
  activeSummaryRun.rpe = activeSummaryRun.rpe === val ? null : val;
  dom.rpeChips.querySelectorAll('.rpe-chip').forEach((b) => {
    b.classList.toggle('is-selected', b.dataset.rpe === activeSummaryRun.rpe);
  });
});

dom.btnSyncRunNow?.addEventListener('click', async () => {
  if (!activeSummaryRun) return;
  activeSummaryRun.notes = dom.runSummaryNotes.value.trim();
  runHistory = upsertRunRecord(activeSummaryRun);
  renderRunHistory();

  if (settings.sheetsUrl) {
    await syncRunRecordToSheet(activeSummaryRun, { silent: false });
  } else {
    showToast('Saved locally. Configure Google Sheet URL in ⚙ Settings to sync.');
  }
});

dom.btnCopyRunGemini?.addEventListener('click', async () => {
  if (!activeSummaryRun) return;
  activeSummaryRun.notes = dom.runSummaryNotes.value.trim();
  try {
    await navigator.clipboard?.writeText(formatRunForGeminiMarkdown(activeSummaryRun));
    showToast('Copied run & segment summary for Gemini!');
  } catch {
    showToast('Could not copy to clipboard.');
  }
});

dom.btnTestAudio.addEventListener('click', () => {
  notifications.testCue();
});

dom.btnClearCache?.addEventListener('click', async () => {
  try {
    if ('serviceWorker' in navigator) {
      const regs = await navigator.serviceWorker.getRegistrations();
      await Promise.all(regs.map((r) => r.unregister()));
    }
    if ('caches' in window) {
      const keys = await caches.keys();
      await Promise.all(keys.map((k) => caches.delete(k)));
    }
  } catch {
    // Ignore cleanup errors.
  }
  location.reload();
});

// =========================================================================
// Core Module Subscriptions
// =========================================================================

engine.addEventListener('tick', (e) => {
  if (e.detail.status === WORKOUT_STATUS.RUNNING) {
    sessionLogger.recordTick(e.detail);
    // If Auto-Pause is enabled and watch stops sending RSC notifications entirely for > 6s
    if (
      settings.autoMotionPause &&
      !demoModeEnabled &&
      ble.status === 'connected' &&
      ble.hasRsc &&
      motionState.lastRscAtMs &&
      Date.now() - motionState.lastRscAtMs >= 6000
    ) {
      motionState.autoPaused = true;
      engine.pause();
      showToast('Auto-paused (watch paused).');
    }
  }
  renderWorkoutSnapshot(e.detail);
});

engine.addEventListener('phaseStart', (e) => {
  const { phase, isWorkoutStart } = e.detail;
  notifications.announcePhaseStart(phase, { isWorkoutStart });
});

engine.addEventListener('phaseWarning', (e) => {
  const { secondsRemaining, nextPhase } = e.detail;
  notifications.announceWarning(secondsRemaining, nextPhase);
});

engine.addEventListener('workoutComplete', (e) => {
  notifications.announceComplete();
  finalizeAndRecordRun({
    totalElapsedSec: e.detail.totalElapsedSec,
    autoSync: true,
    isFullCompletion: true,
  });
});

notifications.onVisualCue((cue) => {
  triggerVisualBannerFlash(cue);
});

ble.addEventListener('status', (e) => {
  renderConnectionState(e.detail);
  if (e.detail.message) {
    showToast(e.detail.message, e.detail.status === 'error' ? 4500 : 2400);
  }
});

ble.addEventListener('log', (e) => {
  if (e.detail?.entry) {
    appLogs.push(e.detail.entry);
    if (appLogs.length > 30) appLogs.shift();
    if (dom.bleDebugLog) {
      dom.bleDebugLog.textContent = appLogs.join('\n');
    }
  }
});

ble.addEventListener('telemetry', (e) => {
  handleIncomingTelemetry(e.detail);
});

simulator.addEventListener('telemetry', (e) => {
  handleIncomingTelemetry(e.detail);
});

// =========================================================================
// Initialization & Service Worker Registration
// =========================================================================

function init() {
  // On launch, auto-select the next uncompleted workout if the saved active one is already done
  if (settings.hideCompletedWorkouts && isWorkoutCompleted(getWorkoutById(activeWorkoutId))) {
    const nextW = findNextUncompletedWorkout(activeWorkoutId);
    if (nextW) {
      activeWorkoutId = nextW.id;
      saveActiveWorkoutId(activeWorkoutId);
      engine.loadWorkout(nextW);
    }
  }

  populateWorkoutSelector();
  renderPresetChips();
  syncSettingsUI();
  updateWakeLockButton();
  renderConnectionState();
  renderWorkoutSnapshot(engine.getSnapshot());
  loadDraftIntoEditor(getWorkoutById(activeWorkoutId));
  renderRunHistory();

  appendBleLog(
    `App v9 | scan=${settings.bleScanMode} | sheets=${Boolean(settings.sheetsUrl)} | autoMotion=${Boolean(settings.autoMotionPause)} | ble=${Boolean(navigator.bluetooth)}`
  );
  appendBleLog(`UA: ${navigator.userAgent}`);

  // Silently sync latest Plan tab & retry any offline pending runs on launch
  if (settings.sheetsUrl && navigator.onLine !== false) {
    syncPlanFromGoogleSheet({ silent: true });
    retryPendingSyncs({ silent: true });
  }

  // Register offline-capable relative Service Worker for PWA & GitHub Pages
  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
    navigator.serviceWorker.register('./sw.js').catch((err) => {
      console.warn('[PWA] Service Worker registration skipped:', err);
    });
  }

  // Public extension namespace for future plugins (charts, FIT/TCX/CSV export, FTMS, HR drift)
  window.__VRD__ = {
    engine,
    ble,
    simulator,
    notifications,
    onTelemetry(fn) {
      telemetrySubscribers.add(fn);
      return () => telemetrySubscribers.delete(fn);
    },
  };
}

init();
