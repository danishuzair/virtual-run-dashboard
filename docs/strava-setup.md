# Strava Auto-Sync Setup (Past Runs + Future Outdoor Runs)

Since your Garmin 945 already syncs to Strava, you can pull **both past runs and every future outdoor run** (with lap/mile splits) automatically into your existing **`Runs`** and **`Segments`** tabs—while automatically skipping indoor runs already logged by the Virtual Run Dashboard.

## One-Time Setup (~3 Minutes)

### 1. Create a Free Personal Strava API App
1. Open [https://www.strava.com/settings/api](https://www.strava.com/settings/api).
2. Create an app (Application Name: `Virtual Run Sheet`, Category: `Training`, Website: `https://danishuzair.github.io/virtual-run-dashboard/`, Authorization Callback Domain: `localhost`).
3. Copy your **Client ID** and **Client Secret**.

### 2. Paste Credentials into Apps Script
1. Open your Google Sheet → **Extensions → Apps Script** (make sure you have the latest [`docs/google-apps-script.gs`](./google-apps-script.gs) pasted in).
2. Fill in `STRAVA_CLIENT_ID` and `STRAVA_CLIENT_SECRET` near the top of the file and click **Save**.

### 3. Authorize Read Access Once
1. Open this URL in your browser (replace `YOUR_CLIENT_ID` with your actual Client ID):
   ```text
   https://www.strava.com/oauth/authorize?client_id=YOUR_CLIENT_ID&response_type=code&redirect_uri=http://localhost&approval_prompt=force&scope=activity:read_all
   ```
2. Click **Authorize**. Your browser will redirect to `http://localhost/?state=&code=XXXXXXXXXXXX&scope=...` (the page itself won't load—that's expected!).
3. Copy the `code` value between `code=` and `&scope`.
4. Temporarily add a 1-line runner at the bottom of your Apps Script:
   ```javascript
   function connectStravaOnce() {
     exchangeStravaAuthCode('PASTE_YOUR_CODE_HERE');
   }
   ```
5. Select **`connectStravaOnce`** from the top toolbar dropdown and click **Run** (then delete `connectStravaOnce` afterward—your refresh token is now saved securely inside Google Script Properties and refreshes automatically forever!).

### 4. Backfill Past Runs & Turn On Hourly Auto-Sync
1. Select **`backfillStravaRuns`** from the toolbar dropdown and click **Run** → pulls up to your last 30 Strava runs + lap/mile splits directly into `Runs` and `Segments`!
2. Select **`setupHourlyStravaTrigger`** from the toolbar dropdown and click **Run** → installs a cloud timer that automatically syncs new outdoor runs every hour.

> **Deduplication:** Whenever you log an indoor treadmill run with the Virtual Run Dashboard (`source = ble`), the Strava sync automatically skips any Strava activity starting within ±20 minutes of that run so your indoor target-HR & drift data is never duplicated.
