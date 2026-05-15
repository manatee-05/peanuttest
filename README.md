# PeanutTest

PeanutTest is a Chrome Manifest V3 browser extension prototype for running and reviewing browser-based test sessions.

## Current Flow

- A proctor opens the extension and creates a protected PeanutTest config JSON containing the encrypted test URL and browser-control settings.
- A student opens the same extension, uploads that protected config, enters their name and the proctor-provided unlock code, and starts the test.
- The extension opens the test site directly in a fullscreen popup window with the browser toolbar hidden, injects a PeanutTest control overlay only into the active runner tab, monitors the session, closes unexpected tabs when configured, and records infractions.
- Students must acknowledge environment monitoring before a session starts. The result includes a Chrome environment snapshot with platform, CPU, memory, and display-count/size signals exposed by Chrome extension APIs.
- Common web dependency origins such as major CDN, font, and package-hosting domains are treated as informational session events instead of integrity infractions.
- If the runner tab or window moves to the background, Chrome reports that focus moved to another app or OS surface, the display count changes, or the pointer leaves the runner window when that proctor setting is enabled, the extension automatically ends the test or records an integrity infraction and marks the result as appropriate.
- During the session, the extension writes a `peanuttest_active=true` browser cookie on the configured test origins. It changes the cookie to `false` when the session ends.
- The student can end the test from the overlay, and configured time limits automatically end the session when reached. The latest result and prior completed results can be downloaded from the extension app after the test window closes.
- A proctor loads the returned result JSON in the extension to inspect the integrity score and infraction history.

## Load Locally

1. Open `chrome://extensions`.
2. Enable Developer mode.
3. Choose **Load unpacked**.
4. Select this folder: `C:\Users\tfoke\Documents\Peanut`.
5. Click the PeanutTest extension icon to open the app.

## Important Browser Limits

This prototype can close tabs, request and re-apply fullscreen popup windows, write same-origin session cookies, end a session when Chrome focus leaves the test window, end a session when the pointer exits the runner viewport, record Chrome-exposed hardware/display signals, and flag display changes, but a browser extension cannot fully secure a testing environment by itself. It cannot control other browsers, other Chrome profiles, virtual machines, screen recording, OS-level shortcuts, phones, or network-level behavior. Chrome can report that its window lost focus; it generally cannot tell the extension which outside app was opened, cannot read a global process list, cannot reliably detect OS screenshots or screen recording, and cannot continuously track global mouse coordinates once the pointer is outside the runner window.

The test site loads as the top-level page instead of inside an iframe, so sites with `X-Frame-Options` or restrictive `frame-ancestors` policies can still run. The PeanutTest overlay is injected programmatically on the active runner tab instead of being registered on every page the browser visits.

The extension intentionally does not capture screenshots, camera, microphone, outside app names, or global process lists. Add any future capture feature behind an explicit consent step, clear retention rules, and a visible session indicator.

## JSON Shapes

Protected config files use an encrypted envelope:

```json
{
  "schemaVersion": 1,
  "kind": "peanuttest.config.locked",
  "protection": {
    "algorithm": "PBKDF2-SHA256+A256GCM",
    "iterations": 210000,
    "salt": "...",
    "iv": "..."
  },
  "payload": "..."
}
```

The encrypted payload contains the test URL and settings. AES-GCM authentication causes edited config files or incorrect unlock codes to fail before a session can start. The sample config in `samples/sample-config.json` uses the unlock code `sample-unlock-code`.

Result files use `kind: "peanuttest.sessionResult"` and include the student name, config summary, start/end time, attempt duration, integrity score, infractions, and event history.

## Next Build Steps

- Add a managed proctor key workflow so unlock codes do not need to be typed on student machines.
- Add optional screenshot/camera/microphone capture only with explicit consent, clear storage rules, and an always-visible session indicator.
- Add exportable HTML/PDF review reports for proctors.
- Add automated browser tests for the student and proctor flows.
