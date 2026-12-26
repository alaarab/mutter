# Busy sessions in the browser and Electron

The largest stalls came from repeated work within a burst. The most disruptive layout issue was in Voice, where later tiles covered names and controls on earlier ones.

## Renderer time

Median milliseconds before → after, lower is better. The same fixture ran against `c1bca745` and this branch on Linux. These timings include event handlers, queued rendering and a layout read. They exclude network time, painting and compositing.

| Workload | Chrome | Electron | Change |
| --- | ---: | ---: | --- |
| 60 consecutive joins | 201.9 → 7.4 | 185.7 → 5.1 | Format the final name list once and fit the notices together. |
| 80 incoming messages | 103.1 → 27.5 | 84.5 → 47.2 | Insert rows immediately for delivery updates and settle scroll position once per burst. |
| 10 speaking transitions | 62.9 → 4.0 | 58.6 → 4.1 | Look up the changed user’s rows and tile directly. Leave other tiles and camera subscriptions alone. |
| 20 arrow keys | 28.6 → 5.9 | 27.7 → 6.0 | Move between sibling rows, skipping headings. Update only the old and new tab stops. |
| One incoming message during a call | 27.3 → 2.9 | 21.9 → 3.0 | Change the unread badge in place. Restore occupancy when chat opens. |
| One mute change in the roster | 7.6 → 8.7 | 8.8 → 8.3 | Share one sorted roster between both lists and reuse the focused row. |

The mute update now builds one roster instead of two. Its elapsed time was mixed, increasing by 1.1 ms in Chrome and dropping by 0.5 ms in Electron.

## Layout

CSS pixels before → after. The screenshots use 12 people in one voice channel, one in a second channel, long names and ten messages. The local server port, clock and ping can vary.

| Defect | Chrome | Electron | Change |
| --- | ---: | ---: | --- |
| Voice tile overlap at 1180 × 720 | 130 → 0 | 130 → 0 | Give tracks the full tile height and scroll from the first row when the room fills. |
| Members horizontal overflow at 900 × 640 | 67 → 0 | 67 → 0 | Truncate long headings, retain the full title on hover and keep counts visible. |
| Empty composer vertical overflow at 390 × 700 | 20 → 0 | 20 → 0 | Ellipsize just the placeholder. Typed text still wraps. |
| Voice controls covering chat at 390 × 700 | 50 → 0 | 50 → 0 | Reserve space above the scrolling conversation, including sticky code headers. |

### Electron · Voice

| Before | After |
| --- | --- |
| ![Electron · Voice before](before/desktop-1180-voice.png) | ![Electron · Voice after](after/desktop-1180-voice.png) |

### Electron · Members and composer

| Before | After |
| --- | --- |
| ![Electron · Members and composer before](before/desktop-900-chat.png) | ![Electron · Members and composer after](after/desktop-900-chat.png) |

### Browser · Voice

| Before | After |
| --- | --- |
| ![Browser · Voice before](before/web-390-voice.png) | ![Browser · Voice after](after/web-390-voice.png) |

### Browser · Chat and composer

| Before | After |
| --- | --- |
| ![Browser · Chat and composer before](before/web-390-chat.png) | ![Browser · Chat and composer after](after/web-390-chat.png) |

## Reproduce

Use Node 22+, Chrome for Testing (151.0.7922.34 here) and the locked Electron runtime (45.8.2). From the repository root, run each client separately with a fresh profile. The script starts a local fake server and uses test audio. The Electron command below uses a private Linux display.

```sh
npm ci --prefix desktop
export CHROME=/path/to/chrome
export SHOTS="$PWD/../captures"
node desktop/test/profile-renderer.mjs
xvfb-run -a desktop/node_modules/.bin/electron desktop/test/profile-renderer.mjs --no-sandbox
```

For the baseline, create a detached worktree at `c1bca745`, copy only `desktop/test/profile-renderer.mjs` into its corresponding directory, and run the same commands there with a separate capture directory. Omit `SHOTS` to skip the screenshot tour.

Measurements use a 1180 × 720 viewport. Each workload runs once to warm up, then seven times with a frame between samples. Chat grows throughout the run. The roster expands to 613 people, 112 in the active voice room, before the last four workloads. The script injects events at the client boundary to isolate UI costs. Timings can vary with machine load. The regression tests check behavior and DOM work without timing thresholds.
