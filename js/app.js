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
  deleteWorkout,
  generateWorkoutId,
  loadActiveWorkoutId,
  loadSettings,
  loadWorkouts,
  resetDefaultWorkouts,
  saveActiveWorkoutId,
  saveSettings,
  toPortableWorkoutJson,
  upsertWorkout,
  validateWorkout,
} from './storage.js?v=5';
import { WORKOUT_STATUS, WorkoutEngine, formatClock, getTotalDurationSec } from './workout-engine.js?v=5';
import { BleManager, formatPaceMinPerMile } from './ble.js?v=5';
import { TelemetrySimulator } from './simulator.js?v=5';
import { NotificationManager } from './notifications.js?v=5';

// =========================================================================
// App State & Core Services
// =========================================================================

let workouts = loadWorkouts();
let activeWorkoutId = loadActiveWorkoutId(workouts);
let settings = loadSettings();
let draftWorkout = null;
let demoModeEnabled = false;
let latestTelemetry = { hr: null, paceSecPerMile: null, speedMps: null, cadence: null, source: null };
let wakeLockSentinel = null;
let wakeLockWanted = false;
let flashTimerId = null;
let toastTimerId = null;

const telemetrySubscribers = new Set();

const engine = new WorkoutEngine(getWorkoutById(activeWorkoutId));
const ble = new BleManager();
const simulator = new TelemetrySimulator();
const notifications = new NotificationManager(settings);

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

  // Workout Builder
  workoutList: document.getElementById('workout-list'),
  btnNewWorkout: document.getElementById('btn-new-workout'),
  btnResetDefaults: document.getElementById('btn-reset-defaults'),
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
  btnTestAudio: document.getElementById('btn-test-audio'),
  bleDebugLog: document.getElementById('ble-debug-log'),
  btnClearCache: document.getElementById('btn-clear-cache'),
  toast: document.getElementById('toast'),
};

// =========================================================================
// Helpers
// =========================================================================

function getWorkoutById(id) {
  return workouts.find((w) => w.id === id) || workouts[0] || null;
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
  renderTelemetry();

  for (const subscriber of telemetrySubscribers) {
    try {
      subscriber(sample);
    } catch {
      // Keep external plugin subscribers isolated.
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

  // Pace (min/mi)
  dom.metricPace.textContent = formatPaceMinPerMile(paceSecPerMile);
  if (speedMps !== null && speedMps !== undefined && speedMps >= 0.4) {
    const mph = (speedMps * 2.236936).toFixed(1);
    dom.metricSpeedSub.textContent = `${mph} mph`;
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
  for (const w of workouts) {
    const opt = document.createElement('option');
    opt.value = w.id;
    opt.textContent = `${w.name} (${formatClock(getTotalDurationSec(w))})`;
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

    const card = document.createElement('div');
    card.className = `workout-item${isActive ? ' is-selected' : ''}`;

    const top = document.createElement('div');
    top.className = 'workout-item-top';

    const info = document.createElement('div');
    const nameEl = document.createElement('div');
    nameEl.className = 'workout-item-name';
    nameEl.textContent = w.name + (isActive ? ' (Active)' : '');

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

    actions.append(btnUse, btnEdit, btnDup, btnDel);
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
  engine.loadWorkout(chosen);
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
  if (ble.status === 'connected') {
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

  if (engine.status === WORKOUT_STATUS.IDLE || engine.status === WORKOUT_STATUS.COMPLETED) {
    if (settings.wakeLockPreferred && isWakeLockSupported() && !wakeLockSentinel) {
      requestWakeLock(true);
    }
  }
  engine.toggleStartPause();
});

dom.btnSkip.addEventListener('click', () => {
  notifications.unlockAudio();
  engine.skipPhase();
});

dom.btnReset.addEventListener('click', () => {
  engine.reset();
  showToast('Workout timer reset.');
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

// Workout Builder Events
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

engine.addEventListener('workoutComplete', () => {
  notifications.announceComplete();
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
  populateWorkoutSelector();
  renderPresetChips();
  syncSettingsUI();
  updateWakeLockButton();
  renderConnectionState();
  renderWorkoutSnapshot(engine.getSnapshot());
  loadDraftIntoEditor(getWorkoutById(activeWorkoutId));

  appendBleLog(
    `App v5 | scan=${settings.bleScanMode} | secure=${window.isSecureContext} | navigator.bluetooth=${Boolean(navigator.bluetooth)}`
  );
  appendBleLog(`UA: ${navigator.userAgent}`);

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
