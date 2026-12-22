/**
 * Virtual Run Dashboard — Google Apps Script (3-Tab Closed-Loop Sync + Strava Auto-Sync)
 *
 * CORE SETUP (One-Time, ~2 minutes):
 * 1. Create a new Google Sheet (e.g., "Virtual Run Log & Plan").
 * 2. Click Extensions -> Apps Script.
 * 3. Delete any starter code, paste this entire file, and set SECRET_TOKEN below.
 * 4. Click Save, then Deploy -> New deployment -> Select type: Web app.
 *    - Execute as: Me
 *    - Who has access: Anyone
 * 5. Authorize permissions, copy the Web App URL (ends in /exec), and paste both
 *    the URL and your SECRET_TOKEN into the dashboard's Settings (gear icon).
 *
 * OPTIONAL STRAVA AUTO-SYNC (for past runs + future outdoor runs):
 * See docs/strava-setup.md for the 2-minute one-time setup using:
 * - exchangeStravaAuthCode('YOUR_CODE')
 * - backfillStravaRuns()
 * - setupHourlyStravaTrigger()
 *
 * Tabs created automatically on first run:
 * - Runs     : 1 summary row per workout (indoor BLE + Strava outdoor)
 * - Segments : 1 row per phase/lap (Warm Up, Zone 2 Easy, Strides, or Strava laps/miles)
 * - Plan     : Flat table of upcoming workouts (editable by you or Gemini)
 */

const SECRET_TOKEN = 'CHANGE_ME_TO_YOUR_SECRET_PASSPHRASE';

// Optional: Fill these in once from https://www.strava.com/settings/api to enable
// automatic Strava outdoor sync & historical backfill (see docs/strava-setup.md).
const STRAVA_CLIENT_ID = '';
const STRAVA_CLIENT_SECRET = '';
const STRAVA_INITIAL_REFRESH_TOKEN = '';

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

function doGet(e) {
  try {
    const params = (e && e.parameter) || {};
    if (!isAuthorized(params.token)) {
      return jsonOut({ ok: false, error: 'Unauthorized: invalid passphrase token.' });
    }

    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const { planSheet } = ensureAllTabs(ss);
    const action = String(params.action || 'getPlan');

    if (action === 'ping') {
      return jsonOut({ ok: true, message: 'Connected to Google Sheet (' + ss.getName() + ').' });
    }

    if (action === 'getPlan') {
      const workouts = readPlanWorkouts(planSheet);
      return jsonOut({
        ok: true,
        sheetName: ss.getName(),
        workouts: workouts,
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
// Strava Auto-Sync (Historical Backfill + Hourly Outdoor Run Sync)
// =========================================================================

/**
 * ONE-TIME HELPER: Exchange the one-time authorization `code` from Strava's
 * browser redirect URL for a permanent refresh token stored in ScriptProperties.
 */
function exchangeStravaAuthCode(authCode) {
  if (!STRAVA_CLIENT_ID || !STRAVA_CLIENT_SECRET) {
    throw new Error('Set STRAVA_CLIENT_ID and STRAVA_CLIENT_SECRET at the top of this script first.');
  }
  if (!authCode) {
    throw new Error('Pass the code=... string from the Strava redirect URL.');
  }

  const resp = UrlFetchApp.fetch('https://www.strava.com/oauth/token', {
    method: 'post',
    payload: {
      client_id: String(STRAVA_CLIENT_ID),
      client_secret: String(STRAVA_CLIENT_SECRET),
      code: String(authCode).trim(),
      grant_type: 'authorization_code',
    },
    muteHttpExceptions: true,
  });

  const data = JSON.parse(resp.getContentText());
  if (!data.refresh_token) {
    throw new Error('Strava token exchange failed: ' + resp.getContentText());
  }

  const props = PropertiesService.getScriptProperties();
  props.setProperty('STRAVA_REFRESH_TOKEN', data.refresh_token);
  props.setProperty('STRAVA_ACCESS_TOKEN', data.access_token || '');
  props.setProperty('STRAVA_EXPIRES_AT', String(data.expires_at || 0));
  Logger.log('Strava connected! Refresh token saved securely to ScriptProperties.');
  return 'Strava connected successfully!';
}

function getStravaAccessToken() {
  if (!STRAVA_CLIENT_ID || !STRAVA_CLIENT_SECRET) {
    throw new Error('Set STRAVA_CLIENT_ID and STRAVA_CLIENT_SECRET first.');
  }

  const props = PropertiesService.getScriptProperties();
  const nowSec = Math.floor(Date.now() / 1000);
  const cachedAccess = props.getProperty('STRAVA_ACCESS_TOKEN');
  const expiresAt = Number(props.getProperty('STRAVA_EXPIRES_AT') || 0);

  if (cachedAccess && expiresAt > nowSec + 120) {
    return cachedAccess;
  }

  const refreshToken = props.getProperty('STRAVA_REFRESH_TOKEN') || STRAVA_INITIAL_REFRESH_TOKEN;
  if (!refreshToken) {
    throw new Error('No Strava refresh token found. Run exchangeStravaAuthCode() once first.');
  }

  const resp = UrlFetchApp.fetch('https://www.strava.com/oauth/token', {
    method: 'post',
    payload: {
      client_id: String(STRAVA_CLIENT_ID),
      client_secret: String(STRAVA_CLIENT_SECRET),
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
    },
    muteHttpExceptions: true,
  });

  const data = JSON.parse(resp.getContentText());
  if (!data.access_token) {
    throw new Error('Strava token refresh failed: ' + resp.getContentText());
  }

  props.setProperty('STRAVA_ACCESS_TOKEN', data.access_token);
  props.setProperty('STRAVA_EXPIRES_AT', String(data.expires_at || 0));
  if (data.refresh_token) {
    props.setProperty('STRAVA_REFRESH_TOKEN', data.refresh_token);
  }
  return data.access_token;
}

function isRunActivity(act) {
  const t = String(act.sport_type || act.type || '').toLowerCase();
  return t.includes('run');
}

function parseLocalDateTimeParts(startDateLocal) {
  // Strava start_date_local example: "2026-12-22T07:15:30Z"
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
  const bleRunTimesByDate = {}; // date -> [minutesOfDay, ...]
  const lastRow = runsSheet.getLastRow();
  if (lastRow < 2) return { existingIds: existingIds, bleRunTimesByDate: bleRunTimesByDate };

  // Columns: 1=run_id, 2=date, 3=start_time, 5=source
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
  // Consider same run if start time is within +/- 20 minutes
  return list.some((m) => Math.abs(m - minutesOfDay) <= 20);
}

function buildRunPayloadFromStrava(detail) {
  const dt = parseLocalDateTimeParts(detail.start_date_local);
  const runId = 'strava_' + detail.id;
  const durationSec = Math.round(detail.moving_time || detail.elapsed_time || 0);
  const miles = detail.distance ? (detail.distance / METERS_PER_MILE).toFixed(2) : null;
  const elevFt = detail.total_elevation_gain
    ? Math.round(detail.total_elevation_gain * FEET_PER_METER)
    : 0;

  // Strava returns running cadence in strides/min (~88); multiply by 2 for steps/min (~176 spm)
  const avgCadence = detail.average_cadence ? Math.round(detail.average_cadence * 2) : null;

  const isIndoor =
    Boolean(detail.trainer) ||
    String(detail.name || '').toLowerCase().includes('treadmill') ||
    String(detail.name || '').toLowerCase().includes('virtual run');

  const noteParts = [];
  if (miles) noteParts.push(miles + ' mi');
  if (elevFt > 0) noteParts.push('+' + elevFt + ' ft elev');
  if (detail.description) noteParts.push(String(detail.description).trim());

  // Prefer Garmin/Strava laps when multiple laps exist; otherwise use mile splits (splits_standard)
  const rawLaps = Array.isArray(detail.laps) ? detail.laps : [];
  const rawMiles = Array.isArray(detail.splits_standard) ? detail.splits_standard : [];
  const useLaps = rawLaps.length > 1 || rawMiles.length === 0;
  const segmentSource = useLaps ? rawLaps : rawMiles;

  const segments = segmentSource.map((item, idx) => {
    const segSec = Math.round(item.moving_time || item.elapsed_time || 0);
    const segMiles = item.distance ? (item.distance / METERS_PER_MILE).toFixed(2) : null;
    const label = useLaps
      ? item.name || 'Lap ' + (idx + 1) + (segMiles ? ' (' + segMiles + ' mi)' : '')
      : 'Mile ' + (item.split || idx + 1);
    const segCadence = item.average_cadence ? Math.round(item.average_cadence * 2) : null;

    return {
      phaseIndex: idx + 1,
      phaseLabel: label,
      plannedSec: segSec,
      actualSec: segSec,
      targetHrMin: null,
      targetHrMax: null,
      avgHr: item.average_heartrate ? Math.round(item.average_heartrate) : null,
      minHr: null,
      maxHr: item.max_heartrate ? Math.round(item.max_heartrate) : null,
      avgPace: formatPaceFromMps(item.average_speed),
      avgCadence: segCadence,
      pctBelowZone: null,
      pctInZone: null,
      pctAboveZone: null,
      hrDriftPct: null,
    };
  });

  return {
    runId: runId,
    date: dt.date,
    startTime: dt.startTime,
    workoutName: detail.name || (isIndoor ? 'Treadmill Run' : 'Outdoor Run'),
    source: isIndoor ? 'strava_indoor' : 'strava_outdoor',
    durationSec: durationSec,
    durationFmt: formatClock(durationSec),
    avgHr: detail.average_heartrate ? Math.round(detail.average_heartrate) : null,
    maxHr: detail.max_heartrate ? Math.round(detail.max_heartrate) : null,
    avgPace: formatPaceFromMps(detail.average_speed),
    avgCadence: avgCadence,
    pctBelowZone: null,
    pctInZone: null,
    pctAboveZone: null,
    hrDriftPct: null,
    rpe: detail.perceived_exertion ? String(detail.perceived_exertion) + '/10' : '',
    notes: noteParts.join(' • '),
    segments: segments,
  };
}

function syncStravaActivitiesInternal(maxActivitiesToCheck) {
  const token = getStravaAccessToken();
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const { runsSheet, segsSheet } = ensureAllTabs(ss);
  const { existingIds, bleRunTimesByDate } = getExistingRunIndex(runsSheet);

  const listUrl =
    'https://www.strava.com/api/v3/athlete/activities?per_page=' +
    Math.min(50, Math.max(1, maxActivitiesToCheck));
  const listResp = UrlFetchApp.fetch(listUrl, {
    headers: { Authorization: 'Bearer ' + token },
    muteHttpExceptions: true,
  });

  if (listResp.getResponseCode() !== 200) {
    throw new Error('Strava list error (' + listResp.getResponseCode() + '): ' + listResp.getContentText());
  }

  const activities = JSON.parse(listResp.getContentText());
  let imported = 0;
  let skipped = 0;

  // Process oldest -> newest so rows append in chronological order
  const runsOnly = activities.filter(isRunActivity).reverse();

  for (let i = 0; i < runsOnly.length; i++) {
    const act = runsOnly[i];
    const runId = 'strava_' + act.id;
    if (existingIds[runId]) {
      skipped += 1;
      continue;
    }

    const dt = parseLocalDateTimeParts(act.start_date_local);
    // Avoid duplicating indoor runs already logged with rich phase data by the Virtual Run Dashboard
    if (matchesExistingBleTreadmillRun(bleRunTimesByDate, dt.date, dt.minutesOfDay)) {
      skipped += 1;
      continue;
    }

    const detailResp = UrlFetchApp.fetch('https://www.strava.com/api/v3/activities/' + act.id, {
      headers: { Authorization: 'Bearer ' + token },
      muteHttpExceptions: true,
    });

    if (detailResp.getResponseCode() !== 200) {
      Logger.log('Skipped activity ' + act.id + ': HTTP ' + detailResp.getResponseCode());
      continue;
    }

    const detail = JSON.parse(detailResp.getContentText());
    const payload = buildRunPayloadFromStrava(detail);
    upsertRun(runsSheet, segsSheet, payload);
    existingIds[runId] = true;
    imported += 1;
  }

  const summary = 'Strava sync complete: ' + imported + ' imported, ' + skipped + ' skipped.';
  Logger.log(summary);
  return summary;
}

/**
 * Scheduled hourly trigger function — pulls recent new outdoor runs (last 10 activities).
 */
function syncRecentStravaRuns() {
  return syncStravaActivitiesInternal(10);
}

/**
 * Manual one-click backfill — imports up to your last 30 runs (safe for Strava API limits).
 * Run again later if you want to keep checking; already-imported runs are automatically skipped.
 */
function backfillStravaRuns() {
  return syncStravaActivitiesInternal(30);
}

/**
 * Run once in the Apps Script editor to enable automatic hourly syncing of future outdoor runs.
 */
function setupHourlyStravaTrigger() {
  const existing = ScriptApp.getProjectTriggers();
  for (let i = 0; i < existing.length; i++) {
    if (existing[i].getHandlerFunction() === 'syncRecentStravaRuns') {
      ScriptApp.deleteTrigger(existing[i]);
    }
  }
  ScriptApp.newTrigger('syncRecentStravaRuns').timeBased().everyHours(1).create();
  Logger.log('Hourly Strava auto-sync trigger installed!');
  return 'Hourly Strava auto-sync trigger installed!';
}
