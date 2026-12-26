# Contributing

Thanks for helping improve **Facebook Engagement & Friend Request Manager**!

## Development Setup

No build step or bundler is required.

1. Clone or fork this repository.
2. Open Chrome and navigate to `chrome://extensions/`.
3. Enable **Developer mode**.
4. Click **Load unpacked** and select the repository root folder.
5. After editing any file, click **Reload** (`↻`) on the extension card and refresh any open Facebook or dashboard tab.

## Guidelines

- Keep the extension **Manifest V3** and **CSP-compliant** (no inline scripts or inline event handlers).
- Keep the dashboard **minimal and clean** — avoid adding unnecessary visual clutter.
- Do **not** add features that fabricate scan results, bypass Facebook rate limits/CAPTCHAs/restrictions, or use unofficial private APIs.
- Preserve **IndexedDB** persistence and immediate restriction-stop behavior.
- Match English desktop labels carefully and document any DOM selector changes clearly in pull requests.

## Reporting Issues

When reporting a Facebook DOM or sending issue, please include:
- The post URL format (e.g., `/posts/`, `/share/p/`, `/share/r/`, `/groups/.../posts/`, `/photo/?fbid=`).
- The exact message shown in **Log** or **Failed** status (or the `outerHTML` of the button/dialog element from Chrome DevTools).
- Chrome version and OS.
