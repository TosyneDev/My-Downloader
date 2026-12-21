# Case Downloader

A browser extension that downloads every file from a police records portal into **one case folder**, several files at a time, with automatic retries. Works in **Chrome, Edge and Brave** on **Mac and Windows**.

## What it does

- **Scan this page:** finds every file on the portal page (videos, audio, PDFs, images, ZIPs) and lets you tick which ones to download.
- **Parallel downloads:** 6 files at once by default (you can set 1 to 16).
- **One folder per case:** everything goes to `Downloads/Case Downloads/<Case name>/`, keeping the real file names.
- **Automatic retries:** if a file fails or your internet drops, it resumes or retries (5 times by default, waiting longer each time).
- **No duplicates:** scanning the same page twice, or page 2 of a portal, only adds new files.
- **Click all "Download" buttons:** for portals that hide files behind buttons (Axon, Genetec, Veritone and others), it clicks each button for you.
- **"Already downloaded" protection:** a file you already have is never downloaded twice. Scans tag it "Already downloaded", downloading it again is rejected with the reason (where it is saved and when), and clicking it again on the portal cancels the download with a notification. If you really need it again (for example you deleted it), use "Download anyway" in the dashboard.
- **Capture mode:** while it's on, *anything* you download from any site goes into the case folder. Use it with a portal's own "Download all" button.
- **Dashboard:** every case as its own coloured line in the left column. The selected case shows a big percentage, files done, GB saved, speed and time left, and a progress track with clickable "stations" (Done, Downloading, Waiting, Failed, Already downloaded) that filter the file list. Search file names, filter by type (video, audio, documents...), "Retry failed", "Open folder" and a CSV report. Light and dark mode follow your computer.
- **On/off switch:** in the popup and the dashboard. Off means the extension sleeps: nothing downloads, Capture mode stops and your normal downloads are left alone. Your cases are kept, and switching back on carries on where it stopped. The toolbar icon shows "OFF", or the number of files still to download.

## Built-in protections

| Problem | What the extension does |
|---|---|
| Portal only loads files as you scroll | The scan scrolls through the page and collects files as they appear |
| Download gets stuck with no progress | After 2 minutes it reconnects, and if still stuck, restarts the file |
| Internet drops or server error | Resumes where it stopped, or retries up to 5 times with growing waits |
| Link expired or you were signed out | Spots the login page or "access denied", deletes the bad file, and tells you to sign in and scan again. Only the missing files get added |
| Computer goes to sleep | Keeps the computer awake while downloads run |
| Disk full | Pauses everything with a clear message instead of failing every file |
| Very long file names (Windows 260 character limit) | Shortens names but keeps the extension (.mp4) |
| Same file twice | Skips files already queued, already on disk, or with the same name under a new link |
| Browser closed mid-download | Picks up again next time the browser opens |
| Chrome's download pop-up appearing for every file | Hidden while a batch runs (can be turned off in the dashboard) |
| Slowing down after months of use | Works from a memory copy and saves in small batches; finished cases leave the list after 30 days (adjustable, files stay on disk) |
| Chrome stopping the extension's background worker mid-batch | Picks up exactly where it was: nothing lost, nothing downloaded twice |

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

### Got a link in an email?

1. Click the Case Downloader icon and type a short **case name** (not the link).
2. Open **"Got links in an email?"** and paste the link. You can paste several links, or even the whole email.
3. Press **Download these links**. Direct download links (like Axon "download" links) go straight into the case folder.
4. Links that open a portal page instead (a Google Drive folder, NextRequest, Box and so on) are flagged. Press **Open them in tabs**, then scan each page.

If you paste a link into the case name box by mistake, the extension moves it to the links box for you.

If the scan finds nothing:

- Press **Click all "Download" buttons**, or
- Tick **Capture mode**, then use the portal's own "Download all" button. Turn Capture mode off when you're done, or your other downloads will also go into that case folder.

## Limits to know about

These come from the browser, the portals or your computer, not from the extension:

- **The browser must stay open** and the computer on. On a laptop, closing the lid still puts it to sleep, so keep it open and plugged in.
- **Chrome uses at most 6 connections per website.** Going above 6 files at once on one portal gives little extra speed.
- **Portals that need you to click "I am not a robot"** (captcha) for each file cannot be automated.
- **Pop-up blocker:** "Click all Download buttons" can miss files on portals that open a new window per file. Allow pop-ups for that portal (icon at the right of the address bar) and run it again.
- **Some links only work inside the page** (temporary "blob" links). Use Capture mode and click them, or use the portal's own "Download all".
- **Google Drive** can block a file for 24 hours if it was downloaded too many times ("download quota exceeded"). The extension shows this as "Got a web page instead of the file".
- **Dropbox folder ZIPs** are limited to under 250 GB and 10,000 files.
- **Developer mode:** Chrome may sometimes show a "developer mode extensions" warning. Click to keep it. Work computers managed by an IT department may block unpacked extensions. Publishing the extension privately on the Chrome Web Store removes both issues.
- **Safari and Firefox** are not supported. Use Chrome, Edge or Brave.
- **Portal changes:** if a portal changes its page layout, scanning may miss files until the extension is updated.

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

Run the tests (needs Node.js and Playwright):

```
cd tests && python3 fake_portal_server.py &
node tests/e2e.js           # scan, parallel download, retries, case folder, click-all
node tests/reliability.js   # scroll-loaded lists, expired links, stuck downloads, duplicates, long names
node tests/paste.js         # links pasted from an email, browser-page errors
node tests/duplicates.js    # "Already downloaded" rejection, same name different size, Download anyway
node tests/power.js         # on/off switch
node tests/restart.js       # background worker stopped twice mid-batch
node tests/stress.js        # months of use: 20 old cases, 3,000 downloads in history, 300-file batch
node tests/scanspeed.js     # scanning a 1,000-file page and a scroll-loaded list
```

## Roadmap

- Version 2: dedicated adapters tuned against real portal pages (send examples).
- Version 3: optional desktop helper for very large cases (multi-connection downloads, resume after a reboot).
