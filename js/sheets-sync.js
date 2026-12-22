/**
 * sheets-sync.js — Client for the 3-tab Google Apps Script Web App (`Runs`, `Segments`, `Plan`).
 *
 * Uses `Content-Type: text/plain;charset=utf-8` on POST requests to stay a CORS
 * "simple request" (avoiding OPTIONS preflight, which Apps Script does not support),
 * making direct browser-to-Sheets sync reliable in Bluefy on iOS and Chrome.
 */

import { validateWorkout } from './storage.js?v=8';

function normalizeUrl(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) throw new Error('Google Sheets Web App URL is not configured.');
  if (!/^https:\/\/.+/i.test(trimmed)) {
    throw new Error('Web App URL must start with https://');
  }
  return trimmed;
}

function makeSheetWorkoutId(name) {
  const slug = String(name || 'plan')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return `sheet-${slug || 'workout'}`;
}

export async function pingSheet({ url, token = '' }) {
  const baseUrl = normalizeUrl(url);
  const sep = baseUrl.includes('?') ? '&' : '?';
  const endpoint = `${baseUrl}${sep}action=ping&token=${encodeURIComponent(token || '')}`;

  const resp = await fetch(endpoint, { method: 'GET', cache: 'no-store' });
  const text = await resp.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error('Sheet did not return JSON. Check that deployment access is set to "Anyone".');
  }
  if (!data.ok) {
    throw new Error(data.error || 'Sheet connection test failed.');
  }
  return data;
}

export async function pushRunToSheet({ url, token = '', run }) {
  const endpoint = normalizeUrl(url);
  if (!run || !run.runId) {
    throw new Error('Invalid run payload.');
  }

  const resp = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'text/plain;charset=utf-8',
    },
    body: JSON.stringify({
      action: 'logRun',
      token: token || '',
      run,
    }),
  });

  const text = await resp.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error('Unexpected response from Google Sheet. Verify the /exec Web App URL.');
  }

  if (!data.ok) {
    throw new Error(data.error || 'Google Sheet rejected the run sync.');
  }
  return data;
}

export async function fetchPlanFromSheet({ url, token = '' }) {
  const baseUrl = normalizeUrl(url);
  const sep = baseUrl.includes('?') ? '&' : '?';
  const endpoint = `${baseUrl}${sep}action=getPlan&token=${encodeURIComponent(token || '')}`;

  const resp = await fetch(endpoint, { method: 'GET', cache: 'no-store' });
  const text = await resp.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error('Could not parse Plan from Google Sheet. Check deployment URL & access.');
  }

  if (!data.ok) {
    throw new Error(data.error || 'Failed to read Plan tab from Google Sheet.');
  }

  const rawWorkouts = Array.isArray(data.workouts) ? data.workouts : [];
  const workouts = rawWorkouts.map((w) => {
    const validated = validateWorkout({
      ...w,
      id: makeSheetWorkoutId(w.name),
    });
    return { ...validated, origin: 'sheet' };
  });

  return {
    sheetName: data.sheetName || 'Google Sheet',
    workouts,
    completedWorkouts:
      data.completedWorkouts && typeof data.completedWorkouts === 'object'
        ? data.completedWorkouts
        : {},
  };
}
