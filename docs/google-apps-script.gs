// =========================================================================
// YOUR PRIVATE CONFIG — LEAVE THIS TOP BLOCK UNTOUCHED ON FUTURE UPDATES
// =========================================================================
const SECRET_TOKEN = 'CHANGE_ME_TO_YOUR_SECRET_PASSPHRASE';
const INTERVALS_API_KEY = '';      // Optional: Intervals.icu -> Settings -> Developer Settings
const INTERVALS_ATHLETE_ID = '0';  // '0' automatically targets your authenticated account

// =========================================================================
// ⬇⬇⬇ COPY & REPLACE EVERYTHING BELOW THIS LINE WHEN UPDATING ⬇⬇⬇
// =========================================================================

/**
 * Virtual Run Dashboard — Google Apps Script (3-Tab Closed-Loop Sync + Intervals.icu Auto-Sync)
 *
 * CORE SETUP (One-Time, ~2 minutes):
 * 1. Create a new Google Sheet (e.g., "Virtual Run Log & Plan").
 * 2. Click Extensions -> Apps Script, paste this file, and set SECRET_TOKEN above.
 * 3. Click Save, then Deploy -> New deployment -> Web app (Execute as: Me, Access: Anyone).
 * 4. Copy the Web App URL (ends in /exec) into the dashboard's Settings (gear icon).
 *
 * OPTIONAL INTERVALS.ICU AUTO-SYNC (100% Free — past Garmin runs + future outdoor runs):
 * 1. Paste your static INTERVALS_API_KEY above (see docs/intervals-setup.md).
 * 2. Run `backfillIntervalsRuns` once to import past runs + lap splits.
 * 3. Run `setupDailyIntervalsTrigger` once to auto-sync future outdoor runs daily (~9 PM).
 *
 * Tabs created automatically on first run:
 * - Runs     : 1 summary row per workout (indoor BLE + Intervals.icu Garmin outdoor)
 * - Segments : 1 row per phase/interval (Warm Up, Zone 2 Easy, Strides, or Garmin laps/intervals)
 * - Plan     : Flat table of upcoming workouts (editable by you or Gemini)
 */

const SHEET_NAMES = {
  RUNS: 'Runs',
  SEGMENTS: 'Segments',
  PLAN: 'Plan',
};

const RUNS_HEADERS = [
  'run_id',
  'date',
  'start_time',
  'workout_name',
  'source',
  'duration_sec',
  'duration_fmt',
  'avg_hr',
  'max_hr',
  'avg_pace',
  'avg_cadence',
  'pct_below_zone',
  'pct_in_zone',
  'pct_above_zone',
  'hr_drift_pct',
  'rpe',
  'notes',
  'distance_mi',
];

const SEGMENTS_HEADERS = [
  'run_id',
  'date',
  'workout_name',
  'phase_index',
  'phase_label',
  'planned_sec',
  'actual_sec',
  'target_hr_min',
  'target_hr_max',
  'avg_hr',
  'min_hr',
  'max_hr',
  'avg_pace',
  'avg_cadence',
  'pct_below_zone',
  'pct_in_zone',
  'pct_above_zone',
  'hr_drift_pct',
  'distance_mi',
];

const PLAN_HEADERS = [
  'workout_name',
  'phase_order',
  'label',
  'duration_sec',
  'target_hr_min',
  'target_hr_max',
  'color',
];

const METERS_PER_MILE = 1609.344;
const FEET_PER_METER = 3.28084;

function jsonOut(payload) {
  return ContentService.createTextOutput(JSON.stringify(payload)).setMimeType(
    ContentService.MimeType.JSON
  );
}

function isAuthorized(token) {
  if (!SECRET_TOKEN || SECRET_TOKEN === 'CHANGE_ME_TO_YOUR_SECRET_PASSPHRASE') {
    return true;
  }
  return String(token || '').trim() === String(SECRET_TOKEN).trim();
}

function getOrCreateSheet(ss, name, headers) {
  let sheet = ss.getSheetByName(name);
  if (!sheet) {
    sheet = ss.insertSheet(name);
  }
  if (sheet.getLastRow() === 0) {
    sheet.appendRow(headers);
    sheet.setFrozenRows(1);
    sheet.getRange(1, 1, 1, headers.length).setFontWeight('bold');
  } else if (sheet.getLastColumn() < headers.length) {
    // Non-destructively append any newly added trailing headers (e.g. distance_mi)
    const startCol = sheet.getLastColumn() + 1;
    const missing = headers.slice(startCol - 1);
    if (missing.length > 0) {
      sheet.getRange(1, startCol, 1, missing.length).setValues([missing]).setFontWeight('bold');
    }
  }
  return sheet;
}

function ensureAllTabs(ss) {
  const runsSheet = getOrCreateSheet(ss, SHEET_NAMES.RUNS, RUNS_HEADERS);
  const segsSheet = getOrCreateSheet(ss, SHEET_NAMES.SEGMENTS, SEGMENTS_HEADERS);
  const planSheet = getOrCreateSheet(ss, SHEET_NAMES.PLAN, PLAN_HEADERS);

  if (planSheet.getLastRow() === 1) {
    planSheet.getRange(2, 1, 2, PLAN_HEADERS.length).setValues([
      ['Sample: 25m Easy + 15m Steady', 1, 'Zone 2 Easy', 1500, 135, 150, '#059669'],
      ['Sample: 25m Easy + 15m Steady', 2, 'Steady', 900, 150, 162, '#d97706'],
    ]);
  }
  return { runsSheet, segsSheet, planSheet };
}

function parseDurationSeconds(val) {
  if (typeof val === 'number' && isFinite(val) && val > 0) {
    return Math.round(val);
  }
  const s = String(val || '').trim().toLowerCase();
  if (!s) return 0;

  if (s.includes(':')) {
    const parts = s.split(':').map((p) => Number(p));
    if (parts.every((n) => isFinite(n))) {
      if (parts.length === 2) return Math.round(parts[0] * 60 + parts[1]);
      if (parts.length === 3) return Math.round(parts[0] * 3600 + parts[1] * 60 + parts[2]);
    }
  }
  const minMatch = s.match(/^(\d+(?:\.\d+)?)\s*(?:m|min|mins|minutes)$/);
  if (minMatch) return Math.round(Number(minMatch[1]) * 60);

  const secMatch = s.match(/^(\d+(?:\.\d+)?)\s*(?:s|sec|secs|seconds)$/);
  if (secMatch) return Math.round(Number(secMatch[1]));

  const num = Number(s);
  return isFinite(num) && num > 0 ? Math.round(num) : 0;
}

function formatClock(totalSeconds) {
  const clamped = Math.max(0, Math.round(Number(totalSeconds) || 0));
  const hours = Math.floor(clamped / 3600);
  const minutes = Math.floor((clamped % 3600) / 60);
  const seconds = clamped % 60;
  const mm = hours > 0 ? String(minutes).padStart(2, '0') : String(minutes);
  const ss = String(seconds).padStart(2, '0');
  return hours > 0 ? hours + ':' + mm + ':' + ss : mm + ':' + ss;
}

function formatPaceFromMps(speedMps) {
  if (!speedMps || !isFinite(speedMps) || speedMps < 0.4) return '';
  const rounded = Math.round(METERS_PER_MILE / speedMps);
  if (rounded <= 0 || rounded > 3600) return '';
  const m = Math.floor(rounded / 60);
  const s = rounded % 60;
  return m + ':' + String(s).padStart(2, '0');
}

function normalizeRunningCadence(rawCadence) {
  const n = Number(rawCadence);
  if (!isFinite(n) || n <= 0) return null;
  // Convert strides/min (~75-100) to steps/min (~150-200); keep full spm values as-is
  return Math.round(n < 120 ? n * 2 : n);
}

function round1OrNull(val) {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  return isFinite(n) ? Math.round(n * 10) / 10 : null;
}

function inferPhaseColor(label, explicitColor) {
  const hex = String(explicitColor || '').trim();
  if (/^#[0-9a-fA-F]{6}$/.test(hex)) return hex.toLowerCase();

  const lower = String(label || '').toLowerCase();
  if (lower.includes('stride') || lower.includes('sprint') || lower.includes('vo2')) return '#dc2626';
  if (lower.includes('tempo') || lower.includes('threshold')) return '#ea580c';
  if (lower.includes('steady') || lower.includes('marathon') || lower.includes('progression')) return '#d97706';
  if (lower.includes('recovery') || lower.includes('rest') || lower.includes('jog')) return '#475569';
  if (lower.includes('easy') || lower.includes('zone 2') || lower.includes('z2') || lower.includes('aerobic')) return '#059669';
  if (lower.includes('warm') || lower.includes('cool')) return '#0284c7';
  return '#0284c7';
}

function optionalNum(val) {
  if (val === '' || val === null || val === undefined) return null;
  const n = Number(val);
  return isFinite(n) && n > 0 ? Math.round(n) : null;
}

function fmtCell(val) {
  return val === null || val === undefined ? '' : val;
}

function readPlanWorkouts(planSheet) {
  const lastRow = planSheet.getLastRow();
  if (lastRow < 2) return [];

  const values = planSheet.getRange(2, 1, lastRow - 1, PLAN_HEADERS.length).getValues();
  const grouped = {};
  const order = [];

  for (let i = 0; i < values.length; i++) {
    const row = values[i];
    const workoutName = String(row[0] || '').trim();
    const phaseOrder = Number(row[1]) || i + 1;
    const label = String(row[2] || '').trim();
    const durationSec = parseDurationSeconds(row[3]);
    const targetHrMin = optionalNum(row[4]);
    const targetHrMax = optionalNum(row[5]);
    const color = inferPhaseColor(label, row[6]);

    if (!workoutName || !label || durationSec < 1) continue;

    if (!grouped[workoutName]) {
      grouped[workoutName] = [];
      order.push(workoutName);
    }
    grouped[workoutName].push({
      _order: phaseOrder,
      label: label,
      durationSec: durationSec,
      targetHrMin: targetHrMin,
      targetHrMax: targetHrMax,
      color: color,
    });
  }

  return order.map((name) => {
    const phases = grouped[name]
      .sort((a, b) => a._order - b._order)
      .map((p) => ({
        label: p.label,
        durationSec: p.durationSec,
        targetHrMin: p.targetHrMin,
        targetHrMax: p.targetHrMax,
        color: p.color,
      }));
    return { name: name, phases: phases };
  });
}

function upsertRun(runsSheet, segsSheet, run) {
  const runId = String(run.runId || '').trim();
  if (!runId) throw new Error('Missing runId');

  const runRow = [
    runId,
    fmtCell(run.date),
    fmtCell(run.startTime),
    fmtCell(run.workoutName),
    fmtCell(run.source),
    fmtCell(run.durationSec),
    fmtCell(run.durationFmt),
    fmtCell(run.avgHr),
    fmtCell(run.maxHr),
    fmtCell(run.avgPace),
    fmtCell(run.avgCadence),
    fmtCell(run.pctBelowZone),
    fmtCell(run.pctInZone),
    fmtCell(run.pctAboveZone),
    fmtCell(run.hrDriftPct),
    fmtCell(run.rpe),
    fmtCell(run.notes),
    fmtCell(run.distanceMi),
  ];

  let updated = false;
  const lastRunRow = runsSheet.getLastRow();
  if (lastRunRow >= 2) {
    const existingIds = runsSheet.getRange(2, 1, lastRunRow - 1, 1).getValues();
    for (let i = 0; i < existingIds.length; i++) {
      if (String(existingIds[i][0]) === runId) {
        runsSheet.getRange(i + 2, 1, 1, runRow.length).setValues([runRow]);
        updated = true;
        break;
      }
    }
  }
  if (!updated) {
    runsSheet.appendRow(runRow);
  }

  const lastSegRow = segsSheet.getLastRow();
  if (lastSegRow >= 2) {
    const segIds = segsSheet.getRange(2, 1, lastSegRow - 1, 1).getValues();
    for (let r = segIds.length - 1; r >= 0; r--) {
      if (String(segIds[r][0]) === runId) {
        segsSheet.deleteRow(r + 2);
      }
    }
  }

  const segments = Array.isArray(run.segments) ? run.segments : [];
  if (segments.length > 0) {
    const segRows = segments.map((s) => [
      runId,
      fmtCell(run.date),
      fmtCell(run.workoutName),
      fmtCell(s.phaseIndex),
      fmtCell(s.phaseLabel),
      fmtCell(s.plannedSec),
      fmtCell(s.actualSec),
      fmtCell(s.targetHrMin),
      fmtCell(s.targetHrMax),
      fmtCell(s.avgHr),
      fmtCell(s.minHr),
      fmtCell(s.maxHr),
      fmtCell(s.avgPace),
      fmtCell(s.avgCadence),
      fmtCell(s.pctBelowZone),
      fmtCell(s.pctInZone),
      fmtCell(s.pctAboveZone),
      fmtCell(s.hrDriftPct),
      fmtCell(s.distanceMi),
    ]);
    segsSheet
      .getRange(segsSheet.getLastRow() + 1, 1, segRows.length, SEGMENTS_HEADERS.length)
      .setValues(segRows);
  }

  return { updated: updated, segmentCount: segments.length };
}

// =========================================================================
// Web App Endpoints (Dashboard <-> Google Sheet)
// =========================================================================

function readCompletedWorkoutMap(runsSheet, planSheet) {
  const completed = {};

  // 1. Any non-demo workout logged in the Runs tab counts as completed
  const lastRunRow = runsSheet.getLastRow();
  if (lastRunRow >= 2) {
    // Col 2=date, Col 4=workout_name, Col 5=source
    const rows = runsSheet.getRange(2, 2, lastRunRow - 1, 4).getValues();
    for (let i = 0; i < rows.length; i++) {
      const rawDate = rows[i][0];
      const dateStr =
        rawDate instanceof Date
          ? Utilities.formatDate(rawDate, Session.getScriptTimeZone(), 'yyyy-MM-dd')
          : String(rawDate || '').slice(0, 10);
      const name = String(rows[i][2] || '').trim();
      const source = String(rows[i][3] || '').trim().toLowerCase();
      if (name && source !== 'sim') {
        completed[name] = dateStr || 'done';
      }
    }
  }

  // 2. Also honor an optional 8th "status" column in Plan if someone marks "done" / "completed"
  const lastPlanRow = planSheet.getLastRow();
  const lastPlanCol = planSheet.getLastColumn();
  if (lastPlanRow >= 2 && lastPlanCol >= 8) {
    const planRows = planSheet.getRange(2, 1, lastPlanRow - 1, 8).getValues();
    for (let i = 0; i < planRows.length; i++) {
      const name = String(planRows[i][0] || '').trim();
      const status = String(planRows[i][7] || '').trim().toLowerCase();
      if (name && (status === 'done' || status === 'completed' || status === 'yes')) {
        if (!completed[name]) completed[name] = 'done';
      }
    }
  }

  return completed;
}

function doGet(e) {
  try {
    const params = (e && e.parameter) || {};
    if (!isAuthorized(params.token)) {
      return jsonOut({ ok: false, error: 'Unauthorized: invalid passphrase token.' });
    }

    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const { runsSheet, planSheet } = ensureAllTabs(ss);
    const action = String(params.action || 'getPlan');

    if (action === 'ping') {
      return jsonOut({ ok: true, message: 'Connected to Google Sheet (' + ss.getName() + ').' });
    }

    if (action === 'getPlan') {
      const workouts = readPlanWorkouts(planSheet);
      const completedWorkouts = readCompletedWorkoutMap(runsSheet, planSheet);
      return jsonOut({
        ok: true,
        sheetName: ss.getName(),
        workouts: workouts,
        completedWorkouts: completedWorkouts,
      });
    }

    return jsonOut({ ok: false, error: 'Unknown GET action: ' + action });
  } catch (err) {
    return jsonOut({ ok: false, error: err && err.message ? err.message : String(err) });
  }
}

function doPost(e) {
  try {
    const rawBody = e && e.postData && e.postData.contents ? e.postData.contents : '{}';
    const body = JSON.parse(rawBody);

    if (!isAuthorized(body.token)) {
      return jsonOut({ ok: false, error: 'Unauthorized: invalid passphrase token.' });
    }

    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const { runsSheet, segsSheet } = ensureAllTabs(ss);
    const action = String(body.action || 'logRun');

    if (action === 'logRun') {
      const result = upsertRun(runsSheet, segsSheet, body.run || {});
      return jsonOut({
        ok: true,
        updated: result.updated,
        segmentCount: result.segmentCount,
      });
    }

    return jsonOut({ ok: false, error: 'Unknown POST action: ' + action });
  } catch (err) {
    return jsonOut({ ok: false, error: err && err.message ? err.message : String(err) });
  }
}

// =========================================================================
// Intervals.icu Auto-Sync (100% Free — Past Garmin Runs + Future Outdoor Runs)
// =========================================================================

function getIntervalsAuthHeader() {
  if (!INTERVALS_API_KEY) {
    throw new Error('Set INTERVALS_API_KEY at the top of this script first (see docs/intervals-setup.md).');
  }
  return {
    Authorization: 'Basic ' + Utilities.base64Encode('API_KEY:' + String(INTERVALS_API_KEY).trim()),
  };
}

function formatYmd(dateObj) {
  const y = dateObj.getFullYear();
  const m = String(dateObj.getMonth() + 1).padStart(2, '0');
  const d = String(dateObj.getDate()).padStart(2, '0');
  return y + '-' + m + '-' + d;
}

function isRunActivity(act) {
  const t = String(act.type || act.sport_type || '').toLowerCase();
  return t.includes('run');
}

function parseLocalDateTimeParts(startDateLocal) {
  const m = String(startDateLocal || '').match(/^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})/);
  if (!m) return { date: '', startTime: '', minutesOfDay: -1 };
  return {
    date: m[1],
    startTime: m[2] + ':' + m[3],
    minutesOfDay: Number(m[2]) * 60 + Number(m[3]),
  };
}

function getExistingRunIndex(runsSheet) {
  const existingIds = {};
  const bleRunTimesByDate = {};
  const lastRow = runsSheet.getLastRow();
  if (lastRow < 2) return { existingIds: existingIds, bleRunTimesByDate: bleRunTimesByDate };

  const rows = runsSheet.getRange(2, 1, lastRow - 1, 5).getValues();
  for (let i = 0; i < rows.length; i++) {
    const id = String(rows[i][0] || '').trim();
    const rawDate = rows[i][1];
    const dateStr =
      rawDate instanceof Date
        ? Utilities.formatDate(rawDate, Session.getScriptTimeZone(), 'yyyy-MM-dd')
        : String(rawDate || '').slice(0, 10);
    const timeStr = String(rows[i][2] || '').trim();
    const source = String(rows[i][4] || '').trim().toLowerCase();

    if (id) existingIds[id] = true;
    if (source === 'ble' && dateStr && /^\d{1,2}:\d{2}/.test(timeStr)) {
      const parts = timeStr.split(':');
      const mins = Number(parts[0]) * 60 + Number(parts[1]);
      if (!bleRunTimesByDate[dateStr]) bleRunTimesByDate[dateStr] = [];
      bleRunTimesByDate[dateStr].push(mins);
    }
  }
  return { existingIds: existingIds, bleRunTimesByDate: bleRunTimesByDate };
}

function matchesExistingBleTreadmillRun(bleRunTimesByDate, date, minutesOfDay) {
  const list = bleRunTimesByDate[date];
  if (!list || minutesOfDay < 0) return false;
  return list.some((m) => Math.abs(m - minutesOfDay) <= 20);
}

function buildRunPayloadFromIntervals(detail) {
  const dt = parseLocalDateTimeParts(detail.start_date_local);
  const runId = 'icu_' + detail.id;
  const durationSec = Math.round(detail.moving_time || detail.elapsed_time || 0);
  const miles = detail.distance ? (detail.distance / METERS_PER_MILE).toFixed(2) : null;
  const elevFt = detail.total_elevation_gain
    ? Math.round(detail.total_elevation_gain * FEET_PER_METER)
    : 0;

  const isIndoor =
    Boolean(detail.trainer) ||
    String(detail.type || '').toLowerCase().includes('virtual') ||
    String(detail.name || '').toLowerCase().includes('treadmill') ||
    String(detail.name || '').toLowerCase().includes('virtual run');

  const noteParts = [];
  if (miles) noteParts.push(miles + ' mi');
  if (elevFt > 0) noteParts.push('+' + elevFt + ' ft elev');
  if (detail.description) noteParts.push(String(detail.description).trim());

  const rawIntervals = Array.isArray(detail.icu_intervals)
    ? detail.icu_intervals
    : Array.isArray(detail.intervals)
      ? detail.intervals
      : [];

  const segments = rawIntervals.map((lap, idx) => {
    const segSec = Math.round(lap.moving_time || lap.elapsed_time || 0);
    const segMiles = lap.distance ? (lap.distance / METERS_PER_MILE).toFixed(2) : null;
    const rawLabel = String(lap.label || '').trim();
    const typeTag = lap.type === 'RECOVERY' ? 'Recovery' : 'Work';
    const label =
      rawLabel ||
      typeTag + ' ' + (idx + 1) + (segMiles ? ' (' + segMiles + ' mi)' : '');

    return {
      phaseIndex: idx + 1,
      phaseLabel: label,
      plannedSec: segSec,
      actualSec: segSec,
      targetHrMin: null,
      targetHrMax: null,
      avgHr: lap.average_heartrate ? Math.round(lap.average_heartrate) : null,
      minHr: lap.min_heartrate ? Math.round(lap.min_heartrate) : null,
      maxHr: lap.max_heartrate ? Math.round(lap.max_heartrate) : null,
      avgPace: formatPaceFromMps(lap.average_speed),
      avgCadence: normalizeRunningCadence(lap.average_cadence),
      pctBelowZone: null,
      pctInZone: null,
      pctAboveZone: null,
      hrDriftPct: round1OrNull(lap.decoupling),
      distanceMi: lap.distance ? Math.round((lap.distance / METERS_PER_MILE) * 100) / 100 : null,
    };
  });

  return {
    runId: runId,
    date: dt.date,
    startTime: dt.startTime,
    workoutName: detail.name || (isIndoor ? 'Treadmill Run' : 'Outdoor Run'),
    source: isIndoor ? 'garmin_indoor' : 'garmin_outdoor',
    durationSec: durationSec,
    durationFmt: formatClock(durationSec),
    distanceMi: detail.distance ? Math.round((detail.distance / METERS_PER_MILE) * 100) / 100 : null,
    avgHr: detail.average_heartrate ? Math.round(detail.average_heartrate) : null,
    maxHr: detail.max_heartrate ? Math.round(detail.max_heartrate) : null,
    avgPace: formatPaceFromMps(detail.average_speed),
    avgCadence: normalizeRunningCadence(detail.average_cadence),
    pctBelowZone: null,
    pctInZone: null,
    pctAboveZone: null,
    hrDriftPct: round1OrNull(detail.decoupling),
    rpe: detail.icu_rpe ? String(detail.icu_rpe) + '/10' : '',
    notes: noteParts.join(' • '),
    segments: segments,
  };
}

function syncIntervalsActivitiesInternal(daysBack, maxToImport) {
  const headers = getIntervalsAuthHeader();
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const { runsSheet, segsSheet } = ensureAllTabs(ss);
  const { existingIds, bleRunTimesByDate } = getExistingRunIndex(runsSheet);

  const now = new Date();
  const oldestDate = new Date(now.getTime() - daysBack * 86400 * 1000);
  const newestDate = new Date(now.getTime() + 86400 * 1000);

  const listUrl =
    'https://intervals.icu/api/v1/athlete/' +
    encodeURIComponent(INTERVALS_ATHLETE_ID) +
    '/activities?oldest=' +
    formatYmd(oldestDate) +
    '&newest=' +
    formatYmd(newestDate);

  const listResp = UrlFetchApp.fetch(listUrl, {
    method: 'get',
    headers: headers,
    muteHttpExceptions: true,
  });

  if (listResp.getResponseCode() !== 200) {
    throw new Error(
      'Intervals.icu list error (' + listResp.getResponseCode() + '): ' + listResp.getContentText()
    );
  }

  const activities = JSON.parse(listResp.getContentText());
  // Sort oldest -> newest so rows append in chronological order
  const runsOnly = activities
    .filter((a) => a && a.id && !a._note && isRunActivity(a))
    .sort((a, b) => String(a.start_date_local || '').localeCompare(String(b.start_date_local || '')));

  let imported = 0;
  let skipped = 0;

  for (let i = 0; i < runsOnly.length; i++) {
    if (imported >= maxToImport) break;
    const act = runsOnly[i];
    const runId = 'icu_' + act.id;

    if (existingIds[runId]) {
      skipped += 1;
      continue;
    }

    const dt = parseLocalDateTimeParts(act.start_date_local);
    // Avoid duplicating indoor runs already logged by Virtual Run Dashboard (+/- 20 min)
    if (matchesExistingBleTreadmillRun(bleRunTimesByDate, dt.date, dt.minutesOfDay)) {
      skipped += 1;
      continue;
    }

    // Fetch full activity details including per-lap/interval splits (?intervals=true)
    const detailUrl =
      'https://intervals.icu/api/v1/activity/' + encodeURIComponent(act.id) + '?intervals=true';
    const detailResp = UrlFetchApp.fetch(detailUrl, {
      method: 'get',
      headers: headers,
      muteHttpExceptions: true,
    });

    const detail =
      detailResp.getResponseCode() === 200 ? JSON.parse(detailResp.getContentText()) : act;

    const payload = buildRunPayloadFromIntervals(detail);
    upsertRun(runsSheet, segsSheet, payload);
    existingIds[runId] = true;
    imported += 1;
  }

  const summary =
    'Intervals.icu sync complete: ' + imported + ' imported, ' + skipped + ' skipped.';
  Logger.log(summary);
  return summary;
}

/**
 * Hourly scheduled trigger — pulls new outdoor runs from the past 14 days.
 */
function syncRecentIntervalsRuns() {
  return syncIntervalsActivitiesInternal(14, 15);
}

/**
 * Manual one-click backfill — pulls up to 40 past runs from the last 180 days (6 months).
 * Safe to run multiple times; already-imported runs are automatically skipped.
 */
function backfillIntervalsRuns() {
  return syncIntervalsActivitiesInternal(180, 40);
}

/**
 * Run once in the Apps Script editor to enable automatic daily syncing (~9 PM) of future outdoor runs.
 */
function setupDailyIntervalsTrigger() {
  const existing = ScriptApp.getProjectTriggers();
  for (let i = 0; i < existing.length; i++) {
    if (existing[i].getHandlerFunction() === 'syncRecentIntervalsRuns') {
      ScriptApp.deleteTrigger(existing[i]);
    }
  }
  ScriptApp.newTrigger('syncRecentIntervalsRuns').timeBased().everyDays(1).atHour(21).create();
  Logger.log('Daily Intervals.icu auto-sync trigger installed (~9 PM)!');
  return 'Daily Intervals.icu auto-sync trigger installed (~9 PM)!';
}

function parsePaceStringToSec(val) {
  if (!val) return null;
  // Handle Google Sheets auto-formatting "8:45" as a Date or plain string
  if (val instanceof Date) {
    // Sheets parses "8:45" as 08:45:00 (hours=min, minutes=sec) or 00:08:45
    const h = val.getHours();
    const m = val.getMinutes();
    const s = val.getSeconds();
    if (h === 0 && (m > 0 || s > 0)) return m * 60 + s;
    if (h > 0 && s === 0) return h * 60 + m;
    return null;
  }
  const m = String(val).trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  const sec = Number(m[1]) * 60 + Number(m[2]);
  return sec > 0 ? sec : null;
}

function parseMilesFromNotes(notes) {
  const m = String(notes || '').match(/(\d+(?:\.\d+)?)\s*mi\b/i);
  if (!m) return null;
  const val = Number(m[1]);
  return isFinite(val) && val > 0 ? Math.round(val * 100) / 100 : null;
}

/**
 * ONE-TIME CLEANUP HELPER:
 * Fixes already-logged rows in `Runs` and `Segments`:
 * - Doubles half-cadence values (< 125) to full spm (safe to run multiple times)
 * - Backfills blank `distance_mi` cells using notes miles or (duration_sec / avg_pace)
 */
function fixExistingRunsCadenceAndDistance() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const { runsSheet, segsSheet } = ensureAllTabs(ss);
  let fixedCadence = 0;
  let fixedDistance = 0;

  // 1. Fix Segments tab (Col 7=actual_sec, Col 13=avg_pace, Col 14=avg_cadence, Col 19=distance_mi)
  const segDistByRunId = {};
  const lastSegRow = segsSheet.getLastRow();
  if (lastSegRow >= 2) {
    const segRange = segsSheet.getRange(2, 1, lastSegRow - 1, SEGMENTS_HEADERS.length);
    const segRows = segRange.getValues();
    let segChanged = false;

    for (let i = 0; i < segRows.length; i++) {
      const row = segRows[i];
      const runId = String(row[0] || '').trim();
      const actualSec = Number(row[6]) || 0;
      const paceSec = parsePaceStringToSec(row[12]);
      const cad = Number(row[13]);
      const existingDist = row[18];

      if (isFinite(cad) && cad > 0 && cad < 125) {
        row[13] = Math.round(cad * 2);
        fixedCadence += 1;
        segChanged = true;
      }

      let distVal = Number(existingDist);
      if ((!existingDist && existingDist !== 0) || !isFinite(distVal) || distVal <= 0) {
        if (actualSec > 0 && paceSec) {
          distVal = Math.round((actualSec / paceSec) * 100) / 100;
          row[18] = distVal;
          fixedDistance += 1;
          segChanged = true;
        }
      }
      if (runId && isFinite(distVal) && distVal > 0) {
        segDistByRunId[runId] = (segDistByRunId[runId] || 0) + distVal;
      }
    }

    if (segChanged) {
      segRange.setValues(segRows);
    }
  }

  // 2. Fix Runs tab (Col 6=duration_sec, Col 10=avg_pace, Col 11=avg_cadence, Col 17=notes, Col 18=distance_mi)
  const lastRunRow = runsSheet.getLastRow();
  if (lastRunRow >= 2) {
    const runRange = runsSheet.getRange(2, 1, lastRunRow - 1, RUNS_HEADERS.length);
    const runRows = runRange.getValues();
    let runChanged = false;

    for (let i = 0; i < runRows.length; i++) {
      const row = runRows[i];
      const runId = String(row[0] || '').trim();
      const durationSec = Number(row[5]) || 0;
      const paceSec = parsePaceStringToSec(row[9]);
      const cad = Number(row[10]);
      const notes = row[16];
      const existingDist = row[17];

      if (isFinite(cad) && cad > 0 && cad < 125) {
        row[10] = Math.round(cad * 2);
        fixedCadence += 1;
        runChanged = true;
      }

      if ((!existingDist && existingDist !== 0) || !isFinite(Number(existingDist)) || Number(existingDist) <= 0) {
        let computed = parseMilesFromNotes(notes);
        if (!computed && durationSec > 0 && paceSec) {
          computed = Math.round((durationSec / paceSec) * 100) / 100;
        }
        if (!computed && runId && segDistByRunId[runId]) {
          computed = Math.round(segDistByRunId[runId] * 100) / 100;
        }
        if (computed && computed > 0) {
          row[17] = computed;
          fixedDistance += 1;
          runChanged = true;
        }
      }
    }

    if (runChanged) {
      runRange.setValues(runRows);
    }
  }

  const msg =
    'Cleanup complete: fixed ' + fixedCadence + ' cadence cells and ' + fixedDistance + ' distance cells.';
  Logger.log(msg);
  return msg;
}
