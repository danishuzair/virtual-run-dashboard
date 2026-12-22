# Virtual Run Dashboard

A zero-build, mobile-first Progressive Web App (PWA) treadmill dashboard designed for **GitHub Pages** and **iPhone via the Bluefy Web BLE browser**.

Connects directly to a **Garmin Forerunner 945** running in **Virtual Run** mode over Web Bluetooth (BLE) for real-time Heart Rate, Pace, and Cadence with zero backend lag, paired with a customizable structured workout engine and automated voice/chime/visual phase cues.

---

## Features

- **Direct Garmin Virtual Run BLE (`js/ble.js`)**
  - Heart Rate Service (`0x180D` / char `0x2A37`), supporting both 8-bit and 16-bit formats.
  - Optional Running Speed & Cadence Service (`0x1814` / char `0x2A53`), converting `1/256 m/s` to `min/mi` pace and displaying cadence (`spm`).
  - Live status badge + one-tap **Reconnect** button on disconnection.
- **Demo / Simulation Mode (`js/simulator.js`)**
  - Phase-aware simulated HR, pace, and cadence stream to test timers, HR zone highlights, and audio/visual alerts without a watch.
- **Structured Workout Engine & Builder (`js/workout-engine.js`, `js/storage.js`)**
  - Drift-free wall-clock timers for **Phase Remaining** and **Total Elapsed**.
  - Pre-loaded templates (*40 min: 25m Easy + 15m Steady*, *Zone 2 + 4x20s Strides*, *Tempo Progression*).
  - Create, edit, reorder, duplicate, delete, and JSON import/export custom workouts persisted in `localStorage`.
  - Visual **Target HR Zone** highlighting (`Below`, `In Zone`, `Above`).
- **iOS-Friendly Audio & Visual Alerts (`js/notifications.js`)**
  - Unlocks Web Audio API and `speechSynthesis` cleanly on the **Start Workout** tap.
  - Announces phase transitions, optional 10-second warnings, synthesized chimes, and a flashing high-contrast phase banner.
- **Treadmill-Readable Dark UI + PWA (`index.html`, `css/styles.css`, `manifest.json`, `sw.js`)**
  - High-contrast dark theme with `tabular-nums`, oversized touch targets, Screen Wake Lock toggle, and offline-capable relative-path Service Worker.

---

## Architecture

```text
virtual-run-dashboard/
├── index.html             # Layout, Dashboard & Workout Builder views
├── manifest.json          # PWA manifest (relative paths for GitHub Pages)
├── sw.js                  # Offline-safe static asset Service Worker
├── css/
│   └── styles.css         # High-contrast dark mode & responsive grid
├── icons/
│   ├── icon.svg
│   ├── icon-192.png
│   └── icon-512.png
└── js/
    ├── app.js             # UI bindings, Wake Lock & module orchestration
    ├── ble.js             # Web Bluetooth connection, HR/RSC parsers, reconnect
    ├── workout-engine.js  # Drift-free timer loop & phase state machine
    ├── storage.js         # localStorage persistence, templates & JSON validation
    ├── notifications.js   # SpeechSynthesis, Web Audio chimes & visual cue hooks
    └── simulator.js       # Phase-aware mock HR/pace/cadence stream
```

### Extensibility Hooks
`js/app.js` exposes `window.__VRD__` (including `onTelemetry(cb)` and the `engine` `EventTarget`) so future modules can be dropped in without rewriting core code:
- **Live HR/Pace Trend Charts**: Subscribe to `window.__VRD__.onTelemetry(sample)` into a ring buffer.
- **Session Export (FIT / TCX / CSV)**: Record `TelemetrySample[]` + `engine` `phaseStart` markers in a future `js/exporter.js`.
- **Echelon / FTMS Treadmill BLE Control**: Add a parallel BLE controller for FTMS (`0x1826`, `0x2ACD`, `0x2AD9`).
- **HR Zone Drift / Aerobic Decoupling**: Compare first-half vs. second-half `speed / HR` efficiency across steady phases.

---

## Deploying to GitHub Pages

No build step or Node toolchain is required. All asset paths are strictly relative (`./...`), so the app works at both root domains and repository subpaths (`https://<username>.github.io/<repo>/`).

1. Push this repository to GitHub (for example, `virtual-run-dashboard`).
2. Open your repository on GitHub and go to **Settings → Pages**.
3. Under **Build and deployment → Source**, choose **Deploy from a branch**.
4. Select branch **`main`** and folder **`/ (root)`**, then click **Save**.
5. Wait ~1 minute for GitHub Pages to publish. Your live HTTPS URL will appear at the top (e.g., `https://<username>.github.io/virtual-run-dashboard/`).

> Web Bluetooth requires HTTPS (`https://...`) or `localhost`. GitHub Pages provides HTTPS automatically.

---

## iPhone + Garmin Forerunner 945 Setup (Bluefy)

Safari on iOS does not support Web Bluetooth natively, so use **Bluefy – Web BLE Browser**:

1. Install **Bluefy – Web BLE Browser** from the iOS App Store.
2. In iOS **Settings → Privacy & Security → Bluetooth**, verify **Bluefy** is allowed to access Bluetooth.
3. On your **Garmin Forerunner 945**:
   - Press the top-right **Start** button and select the **Virtual Run** activity.
   - Wait on the Virtual Run pairing screen (your watch is now advertising BLE Heart Rate `0x180D` and Running Speed & Cadence `0x1814`).
4. Open your GitHub Pages URL inside **Bluefy** (bookmark it for quick access).
5. Tap **Connect Watch**, select your **Forerunner 945** from the BLE picker, and wait for the green status badge.
6. Press **Start** on your watch to begin recording the treadmill run, then tap **Start Workout** in the dashboard.
   - Tapping **Start Workout** unlocks iOS Web Audio and voice cues automatically.
   - Make sure the iPhone physical silent switch is unmuted (or use Bluetooth headphones) to hear voice prompts.
   - **Screen Wake Lock note**: If Bluefy reports `Wake: N/A` on your iOS version, set iOS **Settings → Display & Brightness → Auto-Lock** to **Never** (or a longer interval) while running.

---

## Google Sheets Closed-Loop Sync (Runs, Segments & Plan)

To automatically log every completed workout (overall + per-segment stats) to Google Sheets AND pull structured workouts from a **`Plan`** tab:

1. Create a new Google Sheet (e.g. `Virtual Run Log & Plan`).
2. Open **Extensions → Apps Script**, paste [`docs/google-apps-script.gs`](./docs/google-apps-script.gs), and replace `SECRET_TOKEN` with your own passphrase.
3. Click **Save**, then **Deploy → New deployment → Web app**:
   - **Execute as:** `Me`
   - **Who has access:** `Anyone`
4. Copy the Web App URL (ends in `/exec`).
5. In the dashboard, tap **⚙ Settings**, paste the URL and passphrase **once**, and tap **Test & Sync Plan**.
   - On first sync, the script automatically creates 3 tabs: **`Runs`**, **`Segments`**, and **`Plan`**.
6. *(Optional)* To also auto-sync **past Garmin runs + future outdoor runs** from Strava into the same `Runs` and `Segments` tabs (with automatic deduplication of indoor runs), follow [`docs/strava-setup.md`](./docs/strava-setup.md).

---

## Local Development

Serve the directory with any static HTTP server:

```bash
python3 -m http.server 8765
```

Then open `http://localhost:8765/` in Chrome/Edge (supports Web Bluetooth on desktop) or toggle **Demo Mode** to test without hardware.
