# Case Downloader

A browser extension that downloads every file from a police records portal into **one case folder**, several files at a time, with automatic retries. Works in **Chrome, Edge and Brave** on **Mac and Windows**.

## What it does

- **Scan this page:** finds every file on the portal page (videos, audio, PDFs, images, ZIPs) and lets you tick which ones to download.
- **Parallel downloads:** 6 files at once by default (you can set 1 to 16).
- **One folder per case:** everything goes to `Downloads/Case Downloads/<Case name>/`, keeping the real file names.
- **Automatic retries:** if a file fails or your internet drops, it resumes or retries (5 times by default, waiting longer each time).
- **No duplicates:** scanning the same page twice, or page 2 of a portal, only adds new files.
- **Click all "Download" buttons:** for portals that hide files behind buttons (Axon, Genetec, Veritone and others), it clicks each button for you.
- **Capture mode:** while it's on, *anything* you download from any site goes into the case folder. Use it with a portal's own "Download all" button.
- **Dashboard:** live progress, speed, failures, "Retry failed", and a CSV report of every file.

## Portal support

| Portal | How it works |
|---|---|
| Axon Evidence.com | Scan first. If nothing is found, use **Click all "Download" buttons**, or Axon's "Download all" with **Capture mode** on |
| Dropbox | Scan offers the **whole folder as one ZIP** plus the single file links |
| Google Drive | Scan lists every file in the folder (scroll to the bottom first so all files load) |
| Box | Scan lists every file in the shared folder |
| OneDrive / SharePoint | Scan, or select all and use the site's "Download" button with **Capture mode** on |
| NextRequest, GovQA, JustFOIA | Scan each page of documents. Files already queued are skipped |
| Genetec Clearance, Veritone, WeTransfer | **Click all "Download" buttons**, or the site's own button with **Capture mode** on |
| Any other site | The general scanner finds links to files on any page |

Every portal's layout is different and can change at any time. If a portal doesn't work well, send a description or screenshot of the page (never a working link or password) and a dedicated adapter can be added.

## Install (one time, about 2 minutes)

1. Download this project: on GitHub press **Code > Download ZIP**, then unzip it.
2. Open your browser's extensions page:
   - Chrome: type `chrome://extensions` in the address bar
   - Edge: `edge://extensions`
   - Brave: `brave://extensions`
3. Turn on **Developer mode** (top right in Chrome, left side in Edge).
4. Click **Load unpacked** and pick the **`extension`** folder inside the unzipped project.
5. Click the puzzle icon in the toolbar and **pin** "Case Downloader" so it's always visible.

This is the same on Mac and Windows.

### Recommended browser settings

- Turn **off** "Ask where to save each file before downloading" (Settings > Downloads), or you'll get a save box for every file.
- When a portal asks **"This site is trying to download multiple files"**, click **Allow**.

## How to use it

1. Open the portal page with the files and sign in as usual.
2. Click the **Case Downloader** icon.
3. Type a **case name**, for example `2026-12 Springfield traffic stop`. That becomes the folder name.
4. Press **Scan this page**, check the list, and press **Download**.
5. Press **Open dashboard** to watch progress. You can close the popup and keep browsing. Downloads keep going as long as the browser is open.
6. When it says **ALL FILES COMPLETE**, press **Open folder**.

If the scan finds nothing:

- Press **Click all "Download" buttons**, or
- Tick **Capture mode**, then use the portal's own "Download all" button. Turn Capture mode off when you're done, or your other downloads will also go into that case folder.

## About speed

- Speed is limited by your internet connection and by the police server. Downloading several files at once helps most when the portal is slow per file.
- 6 at a time is a safe default. Try 8 to 10 on fast connections. Going much higher can make some portals block or throttle you.
- For very large cases, keep the computer awake (no sleep) until the download finishes.

## For developers

```
extension/
  manifest.json    Manifest V3
  background.js    Queue, parallel downloads, retries, folder routing, capture mode
  scanner.js       Page scanner and portal adapters, "click all" helper
  popup.*          Toolbar popup
  dashboard.*      Progress dashboard
  shared.js        Helpers (safe file names for Windows and Mac)
tests/
  fake_portal_server.py   Local fake portal, including a file that fails twice
  e2e.js                  Loads the extension in Chromium and checks every file lands in the case folder
```

Run the test:

```
cd tests && python3 fake_portal_server.py &
node tests/e2e.js
```

## Roadmap

- Version 2: dedicated adapters tuned against real portal pages (send examples).
- Version 3: optional desktop helper for very large cases (multi-connection downloads, resume after a reboot).
