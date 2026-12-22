# Intervals.icu Auto-Sync Setup (100% Free — Past Garmin Runs + Future Outdoor Runs)

[Intervals.icu](https://intervals.icu/) syncs directly with **Garmin Connect** for free and provides a free static API key (no subscription, no OAuth token refresh).

## One-Time Setup (~2 Minutes)

### 1. Connect Garmin Connect Directly in Intervals.icu
1. Create a free account at [https://intervals.icu/](https://intervals.icu/).
2. Go to **Settings → Connections → Garmin Connect** and connect your Garmin account directly.
   - *Important:* Connect **Garmin Connect directly** (rather than only via Strava) so the API receives full raw HR, pace, cadence, aerobic decoupling, and Garmin lap splits.
   - Click **Download old data** inside the Garmin box on Intervals.icu if you want your historical runs imported too.

### 2. Copy Your Static API Key
1. Still in **Intervals.icu → Settings**, scroll down to **Developer Settings**.
2. Generate/copy your **API Key**.

### 3. Paste Into Google Apps Script & Run Twice
1. Open your Google Sheet → **Extensions → Apps Script** and paste the latest [`docs/google-apps-script.gs`](./google-apps-script.gs).
2. Paste your API key into `INTERVALS_API_KEY` near the top of the file and click **Save**.
   *(If you already deployed the Web App earlier, click **Deploy → Manage deployments → Edit → New version** so your existing `/exec` URL stays unchanged.)*
3. In the top toolbar dropdown, select **`backfillIntervalsRuns`** and click **Run** → imports up to 40 past runs (last 6 months) + lap/interval splits directly into your **`Runs`** and **`Segments`** tabs!
4. Next, select **`setupDailyIntervalsTrigger`** from the dropdown and click **Run** → installs a cloud timer that automatically pulls new outdoor runs once a day (~9 PM).

> **Automatic Deduplication:** Indoor treadmill runs already logged by your Virtual Run Dashboard (`source = ble`) are automatically skipped (±20 min window) so your indoor target-HR adherence and drift data are never duplicated.
