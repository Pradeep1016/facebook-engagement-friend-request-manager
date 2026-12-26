# Facebook Engagement & Friend Request Manager

An open-source **Chrome Extension (Manifest V3)** that scans Facebook post reactions, shares, and comments across nine categories, filters out duplicate, unidentified, and ineligible profiles, and processes authorized friend requests through your active logged-in Facebook session — with **no individual profile visits**, **IndexedDB persistence**, and **immediate stop** whenever Facebook blocks, refuses, or restricts an action.

> **Disclaimer:** This project is not affiliated with, endorsed by, or sponsored by Meta or Facebook. It operates strictly through standard UI interactions in your own logged-in Chrome browser. It does not fabricate results, use unofficial private APIs, or attempt to bypass Facebook rate limits, CAPTCHAs, or restrictions. Use responsibly and follow Facebook's terms and limits.

## Features

- **1-Click Full Dashboard:** Clicking the extension icon opens a clean, minimal dashboard tab directly.
- **Nine Selectable Categories:**
  - Reactions: **Like**, **Love**, **Care**, **Haha**, **Wow**, **Sad**, **Angry**
  - Engagement: **Share**, **Comment**
  - Choose exactly which categories to scan and send before starting (`All`, `Reactions`, or `Clear`).
- **Two Modes:**
  - **`Start` (Single-Pass Scan & Send):** Opens the post, scans the selected reaction/share/comment lists once, checks each profile on the fly, and sends requests only to profiles that have an **Add friend** option (inline button or on-page hovercard when inline buttons aren't shown) — zero double scrolling and zero profile visits.
  - **`Scan Only`:** Scans and lists eligible profiles first so you can inspect, filter, export CSV, or run **`Send`** afterwards.
- **Automatic Filtering & Deduplication:**
  - Canonicalizes profile URLs (`/profile.php?id=...`, `/people/.../{id}`, `/groups/{gid}/user/{uid}`, `/username`) and strips tracking parameters.
  - Excludes **duplicates**, **unidentified/anonymous users**, **Pages/Groups/non-person links**, **your own profile**, **already friends**, **pending outgoing requests**, **incoming requests**, and **previously sent IDs** tracked in IndexedDB.
- **Safety First (Immediate Stop & Persistence):**
  - Stops immediately on action-blocked dialogs, rate-limit notices, refusal warnings, CAPTCHAs, login loss, redirects to `/checkpoint/`, or consecutive unconfirmed requests.
  - Saves every sent/failed/skipped profile, cross-scan request history, and progress counter in **IndexedDB** (`FBEFM_DB`).
  - Clicking **Stop** saves already-sent requests in **History** and clears the dashboard fresh for the next post.
- **Live Minimal UI:** Real-time **Sent · Failed · Remaining** bar, live **Sent Requests** table (instant row updates, category/status filters, search, and **CSV export**), **History** view, and **Settings** view.

## Installation (Chrome / Chromium)

1. Download or clone this repository:
   ```bash
   git clone https://github.com/Pradeep1016/facebook-engagement-friend-request-manager.git
   ```
2. Open Chrome and go to `chrome://extensions/`.
3. Turn on **Developer mode** (top-right toggle).
4. Click **Load unpacked**.
5. Select the cloned project folder (the folder containing `manifest.json`).
6. Make sure you are signed in to `https://www.facebook.com/` in Chrome.
7. Click the **FB Manager** icon in the Chrome toolbar to open the dashboard.

## How to Use

1. **Select reactions/categories** by clicking any of the 9 chips (`Like`, `Love`, `Care`, `Haha`, `Wow`, `Sad`, `Angry`, `Share`, `Comment`).
2. **Paste a Facebook post or reel link** (supports `/posts/`, `/permalink.php`, `/photo/`, `/groups/.../posts/`, `/watch/`, `/reel/`, `/share/p/`, `/share/r/`).
3. Click **`Start`** to scan and send friend requests in one pass (or **`Scan Only`** to inspect the list first).
4. Watch **`Sent`**, **`Failed`**, **`Remaining`**, and the live **`Sent Requests`** table update in real time.
5. Use **`Pause`**, **`Stop`** (saves history and resets fresh for a new link), **`Post`** (focus the Facebook tab), **`Log`**, or **`CSV`** export as needed.

## Settings

| Setting | Default | Description |
| --- | --- | --- |
| **Delay (seconds)** | `2.5` | Wait time between sent requests (`1.5`–`60`s). Raise to `4–5`s for more conservative pacing. |
| **Max per batch** | `40` | Maximum friend requests to send per run (`1`–`500`). |
| **Max scroll rounds** | `250` | Maximum lazy-load scroll cycles per dialog (`10`–`1000`). |
| **Max comment expands** | `40` | Maximum "View more comments" / reply expansions (`0`–`200`). |
| **Stop after unconfirmed fails** | `2` | Safety circuit breaker if Facebook fails to confirm consecutive clicks (`1`–`10`). |
| **Focus Facebook tab while scanning/sending** | On | Prevents Chrome background-tab throttling for faster, more reliable loading. |
| **Use hovercard when no inline button** | On | Checks Facebook's on-page hovercard popover (no profile visit) when a row has no inline button. |
| **Skip previously sent profiles** | On | Excludes canonical profile IDs already recorded in IndexedDB history. |
| **Keep post tab open when done** | On | Leaves the post tab open for manual inspection. |

## Project Structure

```text
├── manifest.json                   # Chrome Extension Manifest V3 configuration
├── LICENSE                         # MIT License
├── CONTRIBUTING.md                 # Contribution guidelines
├── icons/                          # PNG icons (16, 32, 48, 128 px)
└── src/
    ├── shared/
    │   ├── constants.js            # Categories, statuses, defaults, restriction patterns, messages
    │   ├── url-utils.js            # Post/reel URL parsing & profile canonicalization
    │   └── db.js                   # IndexedDB wrapper (scans, profiles, history, jobs, settings)
    ├── background/
    │   └── service-worker.js       # MV3 service worker, tab manager, persistence, batch orchestration
    ├── content/
    │   └── fb-content.js           # Authorized DOM scanner, single-pass sender & restriction watcher
    └── dashboard/
        ├── dashboard.html          # Minimal full-page dashboard, history & settings UI
        ├── dashboard.css           # Clean compact neutral styling
        └── dashboard.js            # Live state, instant row updates, filters, CSV export
```

## Privacy & Storage

- All data (scans, profile lists, sent history, job state, and settings) is stored **locally in your browser's IndexedDB** (`FBEFM_DB`).
- This extension does **not** use external servers, analytics, telemetry, or remote scripts.
- You can clear request history from **History → Clear** or wipe all local data from **Settings → Clear All Data**.

## Known Limitations

- **Facebook web UI caps:** On very large posts (thousands or 10k+ reactions), Facebook's own web dialog may cap how many entries load in a single scroll session. The extension never bypasses Facebook's server-side limits.
- **No profile visits:** If Facebook does not provide an **Add friend** option inline or via hovercard on the post page, that profile is skipped cleanly.
- **Language / DOM changes:** Selectors target English desktop Facebook labels (`Like`, `Love`, `Add friend`, `Cancel request`, etc.). Facebook periodically updates its Comet markup.

## Contributing

Contributions and selector fixes are welcome — see [CONTRIBUTING.md](CONTRIBUTING.md).

## License

Released under the [MIT License](LICENSE).
