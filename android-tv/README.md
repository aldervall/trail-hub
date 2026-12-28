# Trail Live TV (Android TV App)

A lightweight, fullscreen Android TV app that shows **only the live Trail Hub memory visualization map** (`https://trail.aldervall.se/tv`) with a simple D-pad project dropdown.

- Fullscreen landscape WebView, screen stays on (`FLAG_KEEP_SCREEN_ON`).
- Zero-typing TV pairing: on first launch, displays a 6-character code (e.g. `K7M-4P2`). Click **Pair TV** on your computer at `https://trail.aldervall.se` to sign the TV in permanently (30-day session cookie).
- Simple **Project dropdown** in the top bar (`All Projects (Live)` or any individual project) — press **Menu/Info** on the TV remote to jump straight to the dropdown.
- Locked strictly to `/tv`: refuses navigation to other pages.
- Auto-retries every 5 seconds if the server or Wi-Fi drops, and starts over when loading hangs for 15 seconds (then 30, then 60).
- Press **Back** twice to exit.

## Install on your TV

1. Copy `dist/trail-tv.apk` (or after deploying Trail Hub, use **Downloader** on the TV with `https://trail.aldervall.se/download/trail-tv.apk`).
2. Or install over the network via ADB:
   ```bash
   adb connect <tv-ip>
   adb install -r dist/trail-tv.apk
   ```
3. Launch **Trail Live TV** from your Android TV apps row and pair it once with the 6-character code!

## Build

```bash
./build.sh                                 # -> dist/trail-tv.apk
PUBLISH=1 ./build.sh                       # also copies to ../public/download/trail-tv.apk
TV_URL=https://trail.aldervall.se/tv ./build.sh
```
