/**
 * storage.js — Persistent localStorage store for custom workouts & user settings.
 *
 * Designed for zero-backend GitHub Pages deployment.
 * Extension hook: Add `saveSessionRecord(session)` / `exportSession(format)` here
 * or in a sibling `js/exporter.js` for FIT/TCX/CSV workout history export.
 */

const STORAGE_KEYS = {
  WORKOUTS: 'vrd_v1_workouts',
  ACTIVE_WORKOUT_ID: 'vrd_v1_active_workout_id',
  SETTINGS: 'vrd_v1_settings',
  RUN_HISTORY: 'vrd_v1_run_history',
  COMPLETED_WORKOUTS: 'vrd_v1_completed_workouts',
};

export const PHASE_COLORS = [
  { name: 'Sky (Warm/Cool)', hex: '#0284c7' },
  { name: 'Emerald (Easy/Z2)', hex: '#059669' },
  { name: 'Amber (Steady)', hex: '#d97706' },
  { name: 'Orange (Tempo)', hex: '#ea580c' },
  { name: 'Red (Stride/Hard)', hex: '#dc2626' },
  { name: 'Violet (Threshold)', hex: '#7c3aed' },
  { name: 'Cyan (Aerobic)', hex: '#0891b2' },
  { name: 'Slate (Recovery)', hex: '#475569' },
];

export const PHASE_PRESETS = [
  { label: 'Warm Up', durationSec: 300, targetHrMin: 120, targetHrMax: 135, color: '#0284c7' },
  { label: 'Zone 2 Easy', durationSec: 1200, targetHrMin: 135, targetHrMax: 150, color: '#059669' },
  { label: 'Steady', durationSec: 900, targetHrMin: 150, targetHrMax: 162, color: '#d97706' },
  { label: 'Tempo', durationSec: 600, targetHrMin: 160, targetHrMax: 172, color: '#ea580c' },
  { label: 'Stride', durationSec: 20, targetHrMin: null, targetHrMax: null, color: '#dc2626' },
  { label: 'Recovery', durationSec: 40, targetHrMin: null, targetHrMax: null, color: '#475569' },
  { label: 'Cool Down', durationSec: 300, targetHrMin: 115, targetHrMax: 132, color: '#0284c7' },
];

export const DEFAULT_SETTINGS = {
  voiceEnabled: true,
  chimeEnabled: true,
  warning10sEnabled: true,
  wakeLockPreferred: true,
  bleScanMode: 'garmin', // 'garmin' | 'fitness' | 'all'
  sheetsUrl: '',
  sheetsToken: '',
  autoSyncRuns: true,
  logDemoRuns: false,
  hideCompletedWorkouts: true,
  autoMotionPause: false,
};

export const DEFAULT_WORKOUTS = [
  {
    id: 'template-easy-steady-40',
    name: '40 min: 25m Easy + 15m Steady',
    phases: [
      { label: 'Zone 2 Easy', durationSec: 1500, targetHrMin: 135, targetHrMax: 150, color: '#059669' },
      { label: 'Steady', durationSec: 900, targetHrMin: 150, targetHrMax: 162, color: '#d97706' },
    ],
  },
  {
    id: 'template-z2-strides',
    name: 'Zone 2 + 4x20s Strides',
    phases: [
      { label: 'Warm Up', durationSec: 300, targetHrMin: 120, targetHrMax: 135, color: '#0284c7' },
      { label: 'Zone 2 Easy', durationSec: 1500, targetHrMin: 135, targetHrMax: 150, color: '#059669' },
      { label: 'Stride 1', durationSec: 20, targetHrMin: null, targetHrMax: null, color: '#dc2626' },
      { label: 'Recovery 1', durationSec: 40, targetHrMin: null, targetHrMax: null, color: '#475569' },
      { label: 'Stride 2', durationSec: 20, targetHrMin: null, targetHrMax: null, color: '#dc2626' },
      { label: 'Recovery 2', durationSec: 40, targetHrMin: null, targetHrMax: null, color: '#475569' },
      { label: 'Stride 3', durationSec: 20, targetHrMin: null, targetHrMax: null, color: '#dc2626' },
      { label: 'Recovery 3', durationSec: 40, targetHrMin: null, targetHrMax: null, color: '#475569' },
      { label: 'Stride 4', durationSec: 20, targetHrMin: null, targetHrMax: null, color: '#dc2626' },
      { label: 'Recovery 4', durationSec: 40, targetHrMin: null, targetHrMax: null, color: '#475569' },
      { label: 'Cool Down', durationSec: 300, targetHrMin: 115, targetHrMax: 132, color: '#0284c7' },
    ],
  },
  {
    id: 'template-tempo-progression-35',
    name: 'Tempo Progression (35m)',
    phases: [
      { label: 'Warm Up', durationSec: 300, targetHrMin: 120, targetHrMax: 135, color: '#0284c7' },
      { label: 'Zone 2 Easy', durationSec: 600, targetHrMin: 135, targetHrMax: 150, color: '#059669' },
      { label: 'Tempo', durationSec: 720, targetHrMin: 160, targetHrMax: 172, color: '#ea580c' },
      { label: 'Steady', durationSec: 180, targetHrMin: 150, targetHrMax: 162, color: '#d97706' },
      { label: 'Cool Down', durationSec: 300, targetHrMin: 115, targetHrMax: 132, color: '#0284c7' },
    ],
  },
];

function getStorage() {
  try {
    if (typeof globalThis !== 'undefined' && globalThis.localStorage) {
      return globalThis.localStorage;
    }
  } catch {
    // Ignore storage access errors in restricted browser contexts.
  }
  return null;
}

export function generateWorkoutId(prefix = 'custom') {
  const rand = Math.random().toString(36).slice(2, 8);
  return `${prefix}-${Date.now().toString(36)}-${rand}`;
}

function isHexColor(value) {
  return typeof value === 'string' && /^#[0-9a-fA-F]{6}$/.test(value.trim());
}

function normalizeOptionalHr(value) {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  return Math.round(Math.min(240, Math.max(40, parsed)));
}

/**
 * Validates and normalizes a workout JSON object against the canonical schema:
 * { id?, name: string, phases: [{ label, durationSec, targetHrMin, targetHrMax, color }] }
 */
export function validateWorkout(raw) {
  if (!raw || typeof raw !== 'object') {
    throw new Error('Workout must be a JSON object.');
  }

  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  if (!name) {
    throw new Error('Workout name is required.');
  }

  if (!Array.isArray(raw.phases) || raw.phases.length === 0) {
    throw new Error('Workout must include at least one phase.');
  }

  const phases = raw.phases.map((p, idx) => {
    if (!p || typeof p !== 'object') {
      throw new Error(`Phase ${idx + 1} must be an object.`);
    }
    const label = typeof p.label === 'string' && p.label.trim() ? p.label.trim() : `Phase ${idx + 1}`;
    const durationSec = Math.round(Number(p.durationSec));
    if (!Number.isFinite(durationSec) || durationSec < 1) {
      throw new Error(`Phase "${label}" must have a duration of at least 1 second.`);
    }

    let targetHrMin = normalizeOptionalHr(p.targetHrMin);
    let targetHrMax = normalizeOptionalHr(p.targetHrMax);
    if (targetHrMin !== null && targetHrMax !== null && targetHrMin > targetHrMax) {
      [targetHrMin, targetHrMax] = [targetHrMax, targetHrMin];
    }

    const color = isHexColor(p.color) ? p.color.trim().toLowerCase() : '#0284c7';

    return {
      label,
      durationSec,
      targetHrMin,
      targetHrMax,
      color,
    };
  });

  const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : generateWorkoutId();
  const origin = raw.origin === 'sheet' ? 'sheet' : 'local';
  return { id, name, phases, origin };
}

/**
 * Strips internal id when displaying/exporting portable workout JSON.
 */
export function toPortableWorkoutJson(workout) {
  const clean = validateWorkout(workout);
  return {
    name: clean.name,
    phases: clean.phases,
  };
}

function cloneDefaultWorkouts() {
  return DEFAULT_WORKOUTS.map((w) => validateWorkout(w));
}

export function loadWorkouts() {
  const store = getStorage();
  if (!store) return cloneDefaultWorkouts();

  const raw = store.getItem(STORAGE_KEYS.WORKOUTS);
  if (!raw) {
    const seeded = cloneDefaultWorkouts();
    saveWorkouts(seeded);
    return seeded;
  }

  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.length === 0) {
      const seeded = cloneDefaultWorkouts();
      saveWorkouts(seeded);
      return seeded;
    }
    return parsed.map((w) => validateWorkout(w));
  } catch {
    const seeded = cloneDefaultWorkouts();
    saveWorkouts(seeded);
    return seeded;
  }
}

export function saveWorkouts(workouts) {
  const normalized = workouts.map((w) => validateWorkout(w));
  const store = getStorage();
  if (store) {
    store.setItem(STORAGE_KEYS.WORKOUTS, JSON.stringify(normalized));
  }
  return normalized;
}

export function upsertWorkout(workout) {
  const normalized = validateWorkout(workout);
  const workouts = loadWorkouts();
  const idx = workouts.findIndex((w) => w.id === normalized.id);
  if (idx >= 0) {
    workouts[idx] = normalized;
  } else {
    workouts.unshift(normalized);
  }
  saveWorkouts(workouts);
  return { workout: normalized, workouts };
}

export function deleteWorkout(workoutId) {
  const workouts = loadWorkouts().filter((w) => w.id !== workoutId);
  const next = workouts.length > 0 ? workouts : cloneDefaultWorkouts();
  saveWorkouts(next);
  return next;
}

export function resetDefaultWorkouts() {
  const seeded = cloneDefaultWorkouts();
  saveWorkouts(seeded);
  saveActiveWorkoutId(seeded[0].id);
  return seeded;
}

export function mergeSheetWorkouts(sheetWorkouts) {
  const current = loadWorkouts();
  const localOnly = current.filter((w) => w.origin !== 'sheet' && !String(w.id).startsWith('sheet-'));
  const normalizedSheet = sheetWorkouts.map((w) => ({
    ...validateWorkout(w),
    origin: 'sheet',
  }));
  // Put Sheet-synced workouts at the top so today's Gemini plan is immediately selectable
  const merged = [...normalizedSheet, ...localOnly];
  saveWorkouts(merged);
  return merged;
}

export function loadRunHistory() {
  const store = getStorage();
  if (!store) return [];
  try {
    const raw = store.getItem(STORAGE_KEYS.RUN_HISTORY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function saveRunHistory(runs) {
  const store = getStorage();
  const trimmed = Array.isArray(runs) ? runs.slice(0, 60) : [];
  if (store) {
    store.setItem(STORAGE_KEYS.RUN_HISTORY, JSON.stringify(trimmed));
  }
  return trimmed;
}

export function upsertRunRecord(run) {
  if (!run || !run.runId) return loadRunHistory();
  const history = loadRunHistory();
  const idx = history.findIndex((r) => r.runId === run.runId);
  if (idx >= 0) {
    history[idx] = { ...history[idx], ...run };
  } else {
    history.unshift(run);
  }
  return saveRunHistory(history);
}

export function deleteRunRecord(runId) {
  const next = loadRunHistory().filter((r) => r.runId !== runId);
  return saveRunHistory(next);
}

export function normalizeWorkoutKey(name) {
  return String(name || '').trim().toLowerCase();
}

export function loadCompletedWorkouts() {
  const store = getStorage();
  if (!store) return {};
  try {
    const raw = store.getItem(STORAGE_KEYS.COMPLETED_WORKOUTS);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export function saveCompletedWorkouts(map) {
  const store = getStorage();
  const clean = map && typeof map === 'object' ? map : {};
  if (store) {
    store.setItem(STORAGE_KEYS.COMPLETED_WORKOUTS, JSON.stringify(clean));
  }
  return clean;
}

export function setWorkoutCompleted(workoutName, completed, dateStr = null) {
  const key = normalizeWorkoutKey(workoutName);
  if (!key) return loadCompletedWorkouts();
  const map = loadCompletedWorkouts();
  if (completed) {
    const now = new Date();
    const today =
      dateStr ||
      `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    map[key] = today;
  } else {
    delete map[key];
  }
  return saveCompletedWorkouts(map);
}

export function mergeCompletedWorkouts(remoteMap) {
  if (!remoteMap || typeof remoteMap !== 'object') return loadCompletedWorkouts();
  const map = loadCompletedWorkouts();
  for (const [name, dateStr] of Object.entries(remoteMap)) {
    const key = normalizeWorkoutKey(name);
    if (key && dateStr) {
      map[key] = String(dateStr);
    }
  }
  return saveCompletedWorkouts(map);
}

export function loadActiveWorkoutId(workouts = loadWorkouts()) {
  const store = getStorage();
  const savedId = store ? store.getItem(STORAGE_KEYS.ACTIVE_WORKOUT_ID) : null;
  if (savedId && workouts.some((w) => w.id === savedId)) {
    return savedId;
  }
  return workouts[0]?.id ?? null;
}

export function saveActiveWorkoutId(workoutId) {
  const store = getStorage();
  if (store && workoutId) {
    store.setItem(STORAGE_KEYS.ACTIVE_WORKOUT_ID, workoutId);
  }
}

export function loadSettings() {
  const store = getStorage();
  if (!store) return { ...DEFAULT_SETTINGS };

  try {
    const raw = store.getItem(STORAGE_KEYS.SETTINGS);
    if (!raw) return { ...DEFAULT_SETTINGS };
    const parsed = JSON.parse(raw);
    return {
      voiceEnabled: parsed.voiceEnabled !== undefined ? Boolean(parsed.voiceEnabled) : DEFAULT_SETTINGS.voiceEnabled,
      chimeEnabled: parsed.chimeEnabled !== undefined ? Boolean(parsed.chimeEnabled) : DEFAULT_SETTINGS.chimeEnabled,
      warning10sEnabled:
        parsed.warning10sEnabled !== undefined
          ? Boolean(parsed.warning10sEnabled)
          : DEFAULT_SETTINGS.warning10sEnabled,
      wakeLockPreferred:
        parsed.wakeLockPreferred !== undefined
          ? Boolean(parsed.wakeLockPreferred)
          : DEFAULT_SETTINGS.wakeLockPreferred,
      bleScanMode: ['garmin', 'fitness', 'all'].includes(parsed.bleScanMode)
        ? parsed.bleScanMode
        : DEFAULT_SETTINGS.bleScanMode,
      sheetsUrl: typeof parsed.sheetsUrl === 'string' ? parsed.sheetsUrl.trim() : '',
      sheetsToken: typeof parsed.sheetsToken === 'string' ? parsed.sheetsToken.trim() : '',
      autoSyncRuns:
        parsed.autoSyncRuns !== undefined ? Boolean(parsed.autoSyncRuns) : DEFAULT_SETTINGS.autoSyncRuns,
      logDemoRuns:
        parsed.logDemoRuns !== undefined ? Boolean(parsed.logDemoRuns) : DEFAULT_SETTINGS.logDemoRuns,
      hideCompletedWorkouts:
        parsed.hideCompletedWorkouts !== undefined
          ? Boolean(parsed.hideCompletedWorkouts)
          : DEFAULT_SETTINGS.hideCompletedWorkouts,
      autoMotionPause:
        parsed.autoMotionPause !== undefined
          ? Boolean(parsed.autoMotionPause)
          : DEFAULT_SETTINGS.autoMotionPause,
    };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export function saveSettings(partial) {
  const merged = { ...loadSettings(), ...partial };
  const store = getStorage();
  if (store) {
    store.setItem(STORAGE_KEYS.SETTINGS, JSON.stringify(merged));
  }
  return merged;
}
