/**
 * Virtual Run Dashboard — Google Apps Script (3-Tab Closed-Loop Sync)
 *
 * SETUP (One-Time, ~2 minutes):
 * 1. Create a new Google Sheet (e.g., "Virtual Run Log & Plan").
 * 2. Click Extensions -> Apps Script.
 * 3. Delete any starter code, paste this entire file, and set SECRET_TOKEN below.
 * 4. Click Save, then Deploy -> New deployment -> Select type: Web app.
 *    - Execute as: Me
 *    - Who has access: Anyone
 * 5. Authorize permissions, copy the Web App URL (ends in /exec), and paste both
 *    the URL and your SECRET_TOKEN into the dashboard's Settings (gear icon).
 *
 * Tabs created automatically on first run:
 * - Runs     : 1 summary row per workout
 * - Segments : 1 row per phase/segment (Warm Up, Zone 2 Easy, Stride 1, etc.)
 * - Plan     : Flat table of upcoming workouts (editable by you or Gemini)
 */

const SECRET_TOKEN = 'CHANGE_ME_TO_YOUR_SECRET_PASSPHRASE';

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

function jsonOut(payload) {
  return ContentService.createTextOutput(JSON.stringify(payload)).setMimeType(
    ContentService.MimeType.JSON
  );
}

function isAuthorized(token) {
  if (!SECRET_TOKEN || SECRET_TOKEN === 'CHANGE_ME_TO_YOUR_SECRET_PASSPHRASE') {
    return true; // Allows quick initial testing if user hasn't changed placeholder yet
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

  // Seed Plan tab with one sample workout if completely empty (header only)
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

  // Format: "MM:SS" or "H:MM:SS"
  if (s.includes(':')) {
    const parts = s.split(':').map((p) => Number(p));
    if (parts.every((n) => isFinite(n))) {
      if (parts.length === 2) return Math.round(parts[0] * 60 + parts[1]);
      if (parts.length === 3) return Math.round(parts[0] * 3600 + parts[1] * 60 + parts[2]);
    }
  }
  // Format: "25m" or "25 min"
  const minMatch = s.match(/^(\d+(?:\.\d+)?)\s*(?:m|min|mins|minutes)$/);
  if (minMatch) return Math.round(Number(minMatch[1]) * 60);

  // Format: "20s" or "20 sec"
  const secMatch = s.match(/^(\d+(?:\.\d+)?)\s*(?:s|sec|secs|seconds)$/);
  if (secMatch) return Math.round(Number(secMatch[1]));

  const num = Number(s);
  return isFinite(num) && num > 0 ? Math.round(num) : 0;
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

  // Check if run_id already exists in Runs tab -> update in place (prevents duplicates on note update/retry)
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

  // Replace existing segment rows for this run_id (if any), then append fresh segment rows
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
