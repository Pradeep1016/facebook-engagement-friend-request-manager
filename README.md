# FB Auto Add Friend (Chrome Extension MV3)

A minimal Chrome extension that clicks visible **Add friend** buttons directly on the **currently open Facebook tab** — no dashboard, no separate tab, and no background scanning.

> **Disclaimer:** Not affiliated with Meta or Facebook. Operates strictly in your logged-in browser tab, does not bypass Facebook rate limits or warnings, and **stops immediately** if Facebook shows a restriction, refusal, CAPTCHA, or checkpoint.

## How It Works

1. Open Facebook in Chrome and navigate to any page or popup showing **Add friend** buttons (such as a reactions list, shares list, or friends suggestions).
2. Click the **FB Auto Add** toolbar icon (opens a compact popup — never a separate tab).
3. Set the **Delay (sec)** (default `2`, minimum `1.5`) and click **Start**.
4. It clicks visible **Add friend** buttons inside the viewport (watching for new ones as they appear or as you scroll).
5. Click **Stop** anytime. It also stops automatically and displays a message if Facebook shows a block, `"Can't Send Request"` warning, rate limit, CAPTCHA, or login/checkpoint redirect.

## Installation

1. Clone this repository:
   ```bash
   git clone https://github.com/Pradeep1016/facebook-engagement-friend-request-manager.git
   ```
2. Open `chrome://extensions/` and turn on **Developer mode**.
3. Click **Load unpacked** and select this folder.

## Files

- `manifest.json` — Manifest V3 (`activeTab`, `scripting`, Facebook hosts only)
- `popup.html`, `popup.css`, `popup.js` — Minimal toolbar popup (`Start` / `Stop`, counter, delay)
- `content.js` — Watches and clicks visible **Add friend** buttons on the active tab with immediate restriction stop
- `icons/` — Extension icons (`16`, `32`, `48`, `128 px`)

*(The previous full dashboard version is preserved in git history at commit `28a9e3e`.)*

## License

[MIT](LICENSE)
