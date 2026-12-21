// Case Downloader: background download engine.
// Keeps a queue of files, runs several at once, retries failures and
// routes every file into its case folder inside the Downloads folder.

importScripts('shared.js');

const DEFAULTS = {
  settings: {
    enabled: true, concurrency: 6, retries: 5, rootFolder: 'Case Downloads', paused: false, pauseReason: '', autoClearDays: 30,
    keepAwake: true, hideBubble: true
  },
  jobs: [],
  capture: { active: false, folder: '', caseName: '' },
  lastCase: ''
};

// A download with no new bytes for this long counts as stuck.
const STALL_MS = 2 * 60 * 1000;

// Chrome's download error codes, in plain words.
const ERRORS = {
  FILE_FAILED: 'Could not write the file',
  FILE_ACCESS_DENIED: 'No permission to save here (antivirus or folder permissions)',
  FILE_NO_SPACE: 'Disk is full',
  FILE_NAME_TOO_LONG: 'File name too long for this computer',
  FILE_TOO_LARGE: 'File too large for this drive (FAT32 drives cannot hold files over 4 GB)',
  FILE_VIRUS_INFECTED: 'Blocked by antivirus',
  FILE_TRANSIENT_ERROR: 'Temporary file error',
  FILE_BLOCKED: 'Blocked by browser or computer security settings',
  FILE_SECURITY_CHECK_FAILED: 'Failed the browser security check',
  FILE_TOO_SHORT: 'Server sent less data than expected',
  FILE_HASH_MISMATCH: 'File was corrupted while downloading',
  FILE_SAME_AS_SOURCE: 'File already exists',
  NETWORK_FAILED: 'Network error',
  NETWORK_TIMEOUT: 'Network timed out',
  NETWORK_DISCONNECTED: 'Internet disconnected',
  NETWORK_SERVER_DOWN: 'Server is down',
  NETWORK_INVALID_REQUEST: 'Invalid request',
  SERVER_FAILED: 'Server error',
  SERVER_NO_RANGE: 'Server cannot resume this file',
  SERVER_BAD_CONTENT: 'File not found on the server',
  SERVER_UNAUTHORIZED: 'Not signed in, or the link expired',
  SERVER_CERT_PROBLEM: 'Server security certificate problem',
  SERVER_FORBIDDEN: 'Access denied, or the link expired',
  SERVER_UNREACHABLE: 'Server unreachable',
  SERVER_CONTENT_LENGTH_MISMATCH: 'Server sent the wrong amount of data',
  SERVER_CROSS_ORIGIN_REDIRECT: 'Server redirected somewhere unexpected',
  USER_CANCELED: 'Canceled',
  USER_SHUTDOWN: 'Browser was closed',
  CRASH: 'Browser crashed',
  STALLED: 'Download got stuck (no progress)',
  HTML_INSTEAD_OF_FILE: 'Got a web page instead of the file (signed out, link expired, or download limit reached)'
};

// Retrying these will not help.
const NO_RETRY = new Set([
  'FILE_NO_SPACE', 'FILE_TOO_LARGE', 'FILE_VIRUS_INFECTED', 'FILE_BLOCKED', 'FILE_SECURITY_CHECK_FAILED',
  'SERVER_BAD_CONTENT', 'SERVER_UNAUTHORIZED', 'SERVER_FORBIDDEN', 'SERVER_CERT_PROBLEM', 'HTML_INSTEAD_OF_FILE'
]);
// These mean the link expired or the session ended: scanning the page again gives fresh links.
const NEEDS_RESCAN = new Set(['SERVER_UNAUTHORIZED', 'SERVER_FORBIDDEN', 'HTML_INSTEAD_OF_FILE']);

function describe(code) {
  let msg = ERRORS[code] || code;
  if (NEEDS_RESCAN.has(code)) msg += '. Sign in again, scan the page again and download: only the missing files are added.';
  return msg;
}

// ---------- state (stored in chrome.storage so nothing is lost if the worker restarts) ----------

let lock = Promise.resolve();
let captureCache = { active: false, folder: '' };

// The working copy lives in memory, so reading and changing it is instant however many
// cases there are. Changes are written to storage in small batches (at most every 150 ms).
let cache = null;
let rev = 0;
let flushTimer = null;
let flushing = Promise.resolve();

async function load() {
  if (cache) return cache;
  const s = await chrome.storage.local.get(Object.keys(DEFAULTS).concat('_rev'));
  if (cache) return cache; // loaded by someone else meanwhile
  rev = s._rev || 0;
  cache = {
    settings: { ...DEFAULTS.settings, ...(s.settings || {}) },
    jobs: s.jobs || [],
    capture: { ...DEFAULTS.capture, ...(s.capture || {}) },
    lastCase: s.lastCase || ''
  };
  return cache;
}

function flush() {
  clearTimeout(flushTimer);
  flushTimer = null;
  if (!cache) return flushing;
  rev++;
  const snapshot = { ...cache, _rev: rev };
  flushing = flushing.then(() => chrome.storage.local.set(snapshot)).catch(() => {});
  return flushing;
}

async function save(s) {
  captureCache = { active: s.capture.active && s.settings.enabled, folder: s.capture.folder };
  if (!flushTimer) flushTimer = setTimeout(flush, 150);
  updateBusy(s);
}

// If something else changes the stored data (another copy of the worker, a test, a restore),
// drop the memory copy so the next read picks it up.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  // Our own writes carry an increasing number; only we write it. Anything else came from outside.
  if (changes._rev && changes._rev.newValue <= rev) return;
  cache = null;
});

// Run fn with exclusive access to the state, then save it.
function withState(fn) {
  const p = lock.then(async () => {
    const s = await load();
    const result = await fn(s);
    await save(s);
    return result;
  });
  lock = p.catch(() => {});
  return p;
}

// ---------- tidy-up: finished cases leave the list after a while ----------
// Files stay on disk, and "Already downloaded" still works for them (it uses Chrome's download history).

function pruneOldCases(s) {
  const days = Number(s.settings.autoClearDays);
  if (!days) return 0;
  const cutoff = Date.now() - days * 86400000;
  const last = new Map();
  const busy = new Set();
  for (const j of s.jobs) {
    if (['queued', 'starting', 'active'].includes(j.status)) busy.add(j.folder);
    const t = Math.max(j.doneAt || 0, j.rejectedAt || 0, j.addedAt || 0, j.startedAt || 0);
    last.set(j.folder, Math.max(last.get(j.folder) || 0, t));
  }
  const old = new Set(Array.from(last.entries()).filter(([f, t]) => !busy.has(f) && t && t < cutoff).map(([f]) => f));
  if (!old.size) return 0;
  const before = s.jobs.length;
  s.jobs = s.jobs.filter(j => !old.has(j.folder));
  return before - s.jobs.length;
}

load().then(s => {
  captureCache = { active: s.capture.active && s.settings.enabled, folder: s.capture.folder };
  updateBusy(s);
});

// ---------- while downloading: keep the computer awake and hide Chrome's download pop-up ----------

let busyState = null;
function updateBusy(s) {
  const remaining = s.jobs.filter(j => ['queued', 'starting', 'active'].includes(j.status)).length;
  const on = s.settings.enabled;
  const busy = on && !s.settings.paused && remaining > 0;
  const key = [busy, on, remaining, s.settings.paused, s.settings.keepAwake, s.settings.hideBubble].join('|');
  if (key === busyState) return;
  busyState = key;
  try {
    if (busy && s.settings.keepAwake) chrome.power.requestKeepAwake('system');
    else chrome.power.releaseKeepAwake();
  } catch (e) { /* not supported */ }
  try {
    if (chrome.downloads.setUiOptions) {
      chrome.downloads.setUiOptions({ enabled: !(busy && s.settings.hideBubble) }).catch(() => {});
    }
  } catch (e) { /* not supported */ }
  // Toolbar badge: OFF when switched off, otherwise files still to download.
  try {
    const text = !on ? 'OFF' : (remaining ? String(remaining > 999 ? '999+' : remaining) : '');
    chrome.action.setBadgeText({ text });
    chrome.action.setBadgeBackgroundColor({ color: !on ? '#6b7280' : (s.settings.paused ? '#ffb400' : '#0a5cff') });
    chrome.action.setTitle({ title: on ? 'Case Downloader' : 'Case Downloader (switched off)' });
  } catch (e) { /* not supported */ }
}

// ---------- routing files into the case folder ----------

// Filled just before a download starts, read when Chrome picks the file name.
// Values are { folder, jobId }.
const routeByUrl = new Map();
const routeById = new Map();

function baseName(path) {
  return String(path || '').split(/[\\/]/).pop();
}

// ---------- "Already downloaded" check ----------

function slashPath(p) {
  return String(p || '').replace(/\\/g, '/');
}

// "Clip (2).mp4" and "Clip.mp4" are the same file name (Chrome adds " (2)" for copies).
function plainName(name) {
  return String(name || '').toLowerCase().replace(/ \(\d+\)(\.[^.]*)?$/, '$1');
}

function formatWhen(ms) {
  if (!ms) return '';
  const d = new Date(ms);
  return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) + ' ' +
    d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
}

// ---------- quick lookup of finished downloads ----------
// Built once from Chrome's download history, then kept up to date, so checking a file
// stays instant even with thousands of downloads in the history.

let hist = null;
let histLoading = null;

function lastDirs(path) {
  const parts = slashPath(path).split('/');
  return parts.slice(-3, -1).join('/'); // "Case Downloads/Case name"
}

function histAdd(d) {
  if (!hist || !d || d.state !== 'complete') return;
  histRemove(d.id);
  hist.byId.set(d.id, d);
  for (const u of [d.url, d.finalUrl]) {
    if (!u) continue;
    const k = normalizeUrl(u);
    if (!hist.byUrl.has(k)) hist.byUrl.set(k, []);
    hist.byUrl.get(k).push(d);
  }
  const nk = lastDirs(d.filename) + '|' + plainName(baseName(d.filename));
  if (!hist.byName.has(nk)) hist.byName.set(nk, []);
  hist.byName.get(nk).push(d);
}

function histRemove(id) {
  if (!hist || !hist.byId.has(id)) return;
  const d = hist.byId.get(id);
  hist.byId.delete(id);
  for (const map of [hist.byUrl, hist.byName]) {
    for (const [k, list] of map) {
      const i = list.indexOf(d);
      if (i >= 0) { list.splice(i, 1); if (!list.length) map.delete(k); }
    }
  }
}

async function historyIndex() {
  if (hist) return hist;
  if (!histLoading) {
    histLoading = chrome.downloads.search({ state: 'complete', limit: 0 }).then(list => {
      hist = { byId: new Map(), byUrl: new Map(), byName: new Map() };
      list.forEach(histAdd);
      histLoading = null;
      return hist;
    });
  }
  return histLoading;
}

chrome.downloads.onErased.addListener(id => histRemove(id));

// Finds a finished download that is still on disk and is the same file.
//   folder: case folder to look in (null = any case folder under rootFolder, link match only)
//   name/size: same name in that folder, and same size when both sizes are known
async function findExisting({ folder, rootFolder, url, name, size, excludeId }) {
  const h = await historyIndex();
  const usable = d => d.id !== excludeId && d.exists !== false;
  const inScope = d => folder ? lastDirs(d.filename) === folder : slashPath(d.filename).includes('/' + rootFolder + '/');
  if (url) {
    const hit = (h.byUrl.get(normalizeUrl(url)) || []).find(d => usable(d) && inScope(d));
    if (hit) return hit;
  }
  if (folder && name) {
    const key = folder + '|' + plainName(safeName(name, '', MAX_FILE));
    const hit = (h.byName.get(key) || []).find(d => {
      if (!usable(d)) return false;
      const a = d.fileSize > 0 ? d.fileSize : d.totalBytes;
      return !(a > 0) || !(size > 0) || a === size;
    });
    if (hit) return hit;
  }
  return null;
}

function alreadyReason(d, rootFolder) {
  const path = slashPath(d.filename);
  const i = path.indexOf('/' + rootFolder + '/');
  const shown = i >= 0 ? path.slice(i + 1) : baseName(path);
  return 'Already downloaded: saved as ' + shown + (d.endTime ? ' on ' + formatWhen(Date.parse(d.endTime)) : '');
}

// Records a rejected duplicate so it shows in the dashboard (one row per file, with a count).
function recordDuplicate(s, { folder, name, url, reason, jobId }) {
  if (jobId) {
    // Only a file still waiting or downloading can become a duplicate, never a finished one.
    const j = s.jobs.find(x => x.id === jobId && ['queued', 'starting', 'active'].includes(x.status));
    if (j) {
      j.status = 'duplicate'; j.error = reason; j.downloadId = null; j.rejectedAt = Date.now();
      j.rejectCount = (j.rejectCount || 0) + 1;
      return;
    }
  }
  const key = plainName(name);
  const existing = s.jobs.find(j => j.folder === folder && j.status === 'duplicate' &&
    (normalizeUrl(j.url) === normalizeUrl(url) || (key && plainName(j.name) === key)));
  if (existing) {
    existing.rejectCount = (existing.rejectCount || 1) + 1;
    existing.rejectedAt = Date.now();
    existing.error = reason;
    return;
  }
  s.jobs.push({
    id: crypto.randomUUID(), folder, url, name, status: 'duplicate', error: reason,
    source: 'rejected', attempts: 0, addedAt: Date.now(), rejectedAt: Date.now(), rejectCount: 1
  });
}

// One notification for a burst of rejections (e.g. clicking 50 files again).
let notifyBuffer = [];
let notifyTimer = null;
function notifyDuplicate(name, reason) {
  notifyBuffer.push({ name, reason });
  if (notifyTimer) return;
  notifyTimer = setTimeout(() => {
    const items = notifyBuffer;
    notifyBuffer = [];
    notifyTimer = null;
    const title = items.length === 1 ? 'Already downloaded' : items.length + ' files already downloaded';
    const message = items.length === 1
      ? items[0].name + '\n' + items[0].reason.replace(/^Already downloaded: /, '') + '\nThis download was canceled.'
      : items.slice(0, 3).map(i => i.name).join(', ') + (items.length > 3 ? ' and ' + (items.length - 3) + ' more' : '') +
        '. These downloads were canceled. See the dashboard for details.';
    try {
      chrome.notifications.create({ type: 'basic', iconUrl: 'icons/icon128.png', title, message, priority: 1 });
    } catch (e) { /* notifications not available */ }
  }, 1200);
}

async function rejectDownload(item, record) {
  await chrome.downloads.cancel(item.id).catch(() => {});
  const [now] = await chrome.downloads.search({ id: item.id }).catch(() => []);
  histRemove(item.id);
  if (now && now.state === 'complete') await chrome.downloads.removeFile(item.id).catch(() => {});
  await chrome.downloads.erase({ id: item.id }).catch(() => {});
  await withState(s => recordDuplicate(s, record));
  notifyDuplicate(record.name, record.reason);
  pump();
}

chrome.downloads.onDeterminingFilename.addListener((item, suggest) => {
  decideFilename(item, suggest);
  return true; // we answer asynchronously
});

async function decideFilename(item, suggest) {
  let answered = false;
  const answer = x => {
    if (answered) return;
    answered = true;
    try { x ? suggest(x) : suggest(); } catch (e) { /* already answered */ }
  };
  try {
    const route = routeById.get(item.id) || routeByUrl.get(normalizeUrl(item.url));
    const name = safeName(baseName(item.filename), 'file', MAX_FILE);
    const s = await load();
    const size = item.totalBytes > 0 ? item.totalBytes : (item.fileSize > 0 ? item.fileSize : 0);
    if (!s.settings.enabled && !route) { answer(); return; } // switched off: leave normal downloads alone
    const capture = !route && captureCache.active && captureCache.folder && item.byExtensionId !== chrome.runtime.id;
    const folder = route ? route.folder : (capture ? captureCache.folder : null);

    // Check BEFORE letting Chrome save the file, so even a tiny file cannot slip through.
    // Our own queue downloads are checked unless the user chose "Download anyway".
    // Downloads the extension starts for itself (like the CSV report) are never checked.
    const shouldCheck = route ? !route.force : item.byExtensionId !== chrome.runtime.id;
    if (shouldCheck) {
      const d = await findExisting(folder
        ? { folder, url: item.url, name, size, excludeId: item.id }
        // An ordinary download: only rejected if this exact link is already saved in a case folder.
        : { folder: null, rootFolder: s.settings.rootFolder, url: item.url, excludeId: item.id });
      if (d) {
        await chrome.downloads.cancel(item.id).catch(() => {});
        answer();
        const where = folder || slashPath(d.filename).split('/').slice(-3, -1).join('/');
        await rejectDownload(item, { folder: where, name, url: item.url, reason: alreadyReason(d, s.settings.rootFolder), jobId: route && route.jobId });
        return;
      }
    }

    if (!folder) { answer(); return; }
    answer({ filename: folder + '/' + name, conflictAction: 'uniquify' });
    if (capture) {
      // Capture mode: track the download the portal started, so it shows in the dashboard.
      await withState(st => {
        if (st.jobs.some(j => j.downloadId === item.id)) return;
        st.jobs.push({
          id: crypto.randomUUID(), folder, url: item.url, name,
          status: 'active', downloadId: item.id, attempts: 0, source: 'capture',
          addedAt: Date.now(), startedAt: Date.now(), lastProgressAt: Date.now()
        });
      });
    }
  } catch (e) {
    answer();
  }
}

// ---------- the queue ----------

let pumpTimer = null;

function canRedownload(j) {
  return /^https?:/i.test(j.url || '');
}

async function pump() {
  const picks = await withState(s => {
    if (s.settings.paused || !s.settings.enabled) return [];
    const now = Date.now();
    const running = s.jobs.filter(j => j.status === 'active' || j.status === 'starting').length;
    let slots = Math.max(0, s.settings.concurrency - running);
    const out = [];
    for (const j of s.jobs) {
      if (slots <= 0) break;
      if (j.status === 'queued' && (!j.notBefore || j.notBefore <= now)) {
        j.status = 'starting';
        j.startingAt = now;
        out.push({ id: j.id, url: j.url, folder: j.folder, force: !!j.force });
        slots--;
      }
    }
    return out;
  });

  await Promise.all(picks.map(startJob));
  await scheduleNextPump();
}

async function startJob(job) {
  routeByUrl.set(normalizeUrl(job.url), { folder: job.folder, jobId: job.id, force: job.force });
  try {
    const downloadId = await chrome.downloads.download({ url: job.url, saveAs: false, conflictAction: 'uniquify' });
    routeById.set(downloadId, { folder: job.folder, jobId: job.id, force: job.force });
    // From now on this download is known by its id; the link alone must not match a later manual click.
    routeByUrl.delete(normalizeUrl(job.url));
    await withState(s => {
      const j = s.jobs.find(x => x.id === job.id);
      if (j && j.status === 'starting') {
        j.status = 'active';
        j.downloadId = downloadId;
        j.startedAt = Date.now();
        j.lastProgressAt = Date.now();
        j.lastBytes = 0;
        j.stalls = 0;
      }
    });
  } catch (e) {
    await withState(s => {
      const j = s.jobs.find(x => x.id === job.id);
      if (j) failOrRetry(j, s, String(e && e.message || e));
    });
  } finally {
    routeByUrl.delete(normalizeUrl(job.url));
  }
}

function backoffMs(attempts) {
  return Math.min(60000, 2000 * Math.pow(2, attempts - 1));
}

function failOrRetry(j, s, code) {
  j.attempts = (j.attempts || 0) + 1;
  j.errorCode = code;
  j.error = describe(code);
  if (j.source === 'paste' && code === 'HTML_INSTEAD_OF_FILE') {
    j.error = 'This link opens a web page, not a file. Open the link in Chrome, sign in if asked, ' +
      'then click Case Downloader and press "Scan this page" (or turn on Capture mode and use the page\'s Download button).';
  }
  j.downloadId = null;
  if (code === 'FILE_NO_SPACE') {
    // Every other file would fail too: stop and tell the user.
    j.status = 'queued';
    j.attempts = 0;
    s.settings.paused = true;
    s.settings.pauseReason = 'Your disk is full. Free up space (or choose another download folder in browser settings), then press "Resume all".';
    return;
  }
  if (!canRedownload(j)) {
    j.status = 'failed';
    j.error += '. This file was started by the portal page: download it from the page again.';
    return;
  }
  if (!NO_RETRY.has(code) && j.attempts <= s.settings.retries) {
    j.status = 'queued';
    j.notBefore = Date.now() + backoffMs(j.attempts);
  } else {
    j.status = 'failed';
  }
}

async function scheduleNextPump() {
  const s = await load();
  const waiting = s.jobs.filter(j => j.status === 'queued' && j.notBefore && j.notBefore > Date.now());
  if (pumpTimer) clearTimeout(pumpTimer);
  pumpTimer = null;
  if (waiting.length && !s.settings.paused && s.settings.enabled) {
    const next = Math.min(...waiting.map(j => j.notBefore));
    pumpTimer = setTimeout(pump, Math.max(500, next - Date.now() + 50));
  }
}

// A finished "download" that is really a web page (login screen, "link expired", quota page).
function isHtmlInsteadOfFile(item, j) {
  const mime = String(item.mime || '').toLowerCase();
  if (!mime.startsWith('text/html') && !/\.html?$/i.test(item.filename || '')) return false;
  // Only fine if we were actually expecting a web page.
  let urlPath = '';
  try { urlPath = new URL(j.url).pathname; } catch (e) { /* ignore */ }
  const expected = fileKey(j.name) ? j.name : urlPath;
  return !/\.(html?|xhtml|mht|mhtml)$/i.test(expected || '');
}

// ---------- reacting to download progress ----------

chrome.downloads.onChanged.addListener(async delta => {
  if (!delta.state) return;
  const state = delta.state.current;
  if (state !== 'complete' && state !== 'interrupted') return;

  const [item] = await chrome.downloads.search({ id: delta.id });
  if (item && item.state === 'complete') histAdd(item);
  const actions = [];

  await withState(s => {
    let j = s.jobs.find(x => x.downloadId === delta.id);
    if (!j && item) {
      // The download finished before we stored its id.
      j = s.jobs.find(x => x.status === 'starting' && normalizeUrl(x.url) === normalizeUrl(item.url));
    }
    if (!j || j.status === 'canceled' || j.status === 'duplicate') return;
    j.downloadId = delta.id;

    if (state === 'complete') {
      if (item && isHtmlInsteadOfFile(item, j)) {
        histRemove(delta.id);
        actions.push(() => chrome.downloads.removeFile(delta.id).catch(() => {}));
        failOrRetry(j, s, 'HTML_INSTEAD_OF_FILE');
        return;
      }
      j.status = 'done';
      j.error = '';
      j.errorCode = '';
      j.doneAt = Date.now();
      if (item) {
        j.savedAs = item.filename;
        j.bytes = item.fileSize || item.bytesReceived || 0;
      }
      return;
    }

    let code = (delta.error && delta.error.current) || (item && item.error) || 'NETWORK_FAILED';
    if (code === 'USER_CANCELED' && j.stallRestart) {
      // We canceled it ourselves because it was stuck.
      j.stallRestart = false;
      code = 'STALLED';
    } else if (code === 'USER_CANCELED') {
      j.status = 'canceled';
      j.error = 'Canceled';
      return;
    }
    if (item && item.canResume && !NO_RETRY.has(code) && code !== 'STALLED' && (j.attempts || 0) < s.settings.retries) {
      j.attempts = (j.attempts || 0) + 1;
      j.error = describe(code) + ' (resuming)';
      j.lastProgressAt = Date.now();
      const id = delta.id;
      actions.push(() => new Promise(r => setTimeout(r, 3000)).then(() => chrome.downloads.resume(id)).catch(async () => {
        await withState(st => {
          const x = st.jobs.find(k => k.downloadId === id);
          if (x) failOrRetry(x, st, code);
        });
        pump();
      }));
      return;
    }
    failOrRetry(j, s, code);
  });

  for (const a of actions) a();
  pump();
});

// ---------- watchdog: runs every 30 seconds ----------
// Fixes anything missed while the worker was asleep, restarts stuck downloads,
// and resumes downloads that were cut off when the browser closed.

async function reconcile() {
  const s = await load();
  const found = {};
  for (const j of s.jobs) {
    if (j.status !== 'active' || j.downloadId == null) continue;
    const [item] = await chrome.downloads.search({ id: j.downloadId });
    found[j.downloadId] = item || null;
  }
  const actions = [];
  await withState(st => {
    const now = Date.now();
    pruneOldCases(st);
    for (const j of st.jobs) {
      if (j.status === 'starting' && now - (j.startingAt || 0) > 60000) j.status = 'queued';
      if (j.status !== 'active' || j.downloadId == null || !(j.downloadId in found)) continue;
      const item = found[j.downloadId];
      const id = j.downloadId;
      if (!item) {
        failOrRetry(j, st, 'NETWORK_FAILED');
      } else if (item.state === 'complete') {
        if (isHtmlInsteadOfFile(item, j)) {
          histRemove(id);
          actions.push(() => chrome.downloads.removeFile(id).catch(() => {}));
          failOrRetry(j, st, 'HTML_INSTEAD_OF_FILE');
        } else {
          j.status = 'done';
          j.savedAs = item.filename;
          j.bytes = item.fileSize || item.bytesReceived || 0;
        }
      } else if (item.state === 'interrupted') {
        if (item.error === 'USER_CANCELED' && !j.stallRestart) {
          j.status = 'canceled'; j.error = 'Canceled';
        } else if (item.canResume && !NO_RETRY.has(item.error) && (j.attempts || 0) < st.settings.retries) {
          j.attempts = (j.attempts || 0) + 1;
          j.error = describe(item.error) + ' (resuming)';
          j.lastProgressAt = now;
          actions.push(() => chrome.downloads.resume(id).catch(() => {}));
        } else {
          failOrRetry(j, st, j.stallRestart ? 'STALLED' : (item.error || 'NETWORK_FAILED'));
          j.stallRestart = false;
        }
      } else if (item.state === 'in_progress' && !item.paused && !st.settings.paused && st.settings.enabled) {
        // Stuck download check.
        if (item.bytesReceived !== j.lastBytes) {
          j.lastBytes = item.bytesReceived;
          j.lastProgressAt = now;
        } else if (now - (j.lastProgressAt || now) > (st.settings.stallMs || STALL_MS)) {
          j.stalls = (j.stalls || 0) + 1;
          j.lastProgressAt = now;
          if (j.stalls === 1 && item.canResume) {
            // First try: pause and resume, which reconnects but keeps what was downloaded.
            j.error = 'Got stuck, reconnecting';
            actions.push(() => chrome.downloads.pause(id).then(() => chrome.downloads.resume(id)).catch(() => {}));
          } else if (canRedownload(j)) {
            // Still stuck: cancel and start again.
            j.stallRestart = true;
            actions.push(() => chrome.downloads.cancel(id).catch(() => {}));
          }
        }
      }
    }
  });
  for (const a of actions) await a();
  await pump();
}

self.addEventListener('beforeunload', () => { if (flushTimer) flush(); });

chrome.alarms.create('watchdog', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(a => { if (a.name === 'watchdog') reconcile(); });
chrome.runtime.onStartup.addListener(reconcile);
chrome.runtime.onInstalled.addListener(reconcile);

// ---------- messages from the popup and dashboard ----------

function fileKey(name) {
  // A name only identifies a file if it has a real extension (e.g. BWC_0012.mp4).
  const n = String(name || '').trim().toLowerCase();
  return /\.[a-z0-9]{2,5}$/.test(n) ? n : '';
}

// Is this file already downloaded (and still on disk), or already waiting in the queue?
async function classify(s, folder, it) {
  const url = normalizeUrl(it.url);
  const key = fileKey(it.name);
  const caseJobs = s.jobs.filter(j => j.folder === folder);
  if (caseJobs.some(j => ['queued', 'starting', 'active'].includes(j.status) &&
      (normalizeUrl(j.url) === url || (key && fileKey(j.name) === key)))) {
    return { kind: 'queued', reason: 'Already in the download queue' };
  }
  // Same link, or same file name (portals like Axon give a new link on every visit).
  const d = await findExisting({ folder, url, name: key ? it.name : '' });
  if (d) return { kind: 'downloaded', reason: alreadyReason(d, s.settings.rootFolder) };
  return null;
}

const handlers = {
  async getState() {
    return load();
  },

  async addJobs({ caseName, items, force }) {
    await historyIndex();
    const result = await withState(async s => {
      const folder = caseFolder(s.settings.rootFolder, caseName);
      s.lastCase = caseName;
      let added = 0, replaced = 0, inQueue = 0;
      const rejected = [];
      for (const it of items) {
        const url = normalizeUrl(it.url);
        const verdict = await classify(s, folder, it);
        if (force && verdict && verdict.kind === 'downloaded') {
          // The user chose "download again anyway".
          s.jobs = s.jobs.filter(j => !(j.folder === folder && j.status === 'duplicate' && normalizeUrl(j.url) === url));
          s.jobs.push({
            id: crypto.randomUUID(), folder, url, name: it.name || '', type: it.type || '', force: true,
            status: 'queued', attempts: 0, source: it.source === 'paste' ? 'paste' : 'scan', addedAt: Date.now()
          });
          added++;
          continue;
        }
        if (verdict && verdict.kind === 'queued') { inQueue++; continue; }
        if (verdict && verdict.kind === 'downloaded') {
          const name = it.name || baseName(new URL(url).pathname) || url;
          recordDuplicate(s, { folder, name, url, reason: verdict.reason });
          rejected.push({ name, reason: verdict.reason });
          continue;
        }
        // A failed or canceled copy of this file is replaced by the fresh link.
        const key = fileKey(it.name);
        const before = s.jobs.length;
        s.jobs = s.jobs.filter(j => !(j.folder === folder && ['failed', 'canceled', 'duplicate'].includes(j.status) &&
          (normalizeUrl(j.url) === url || (key && fileKey(j.name) === key))));
        if (s.jobs.length < before) replaced++;
        s.jobs.push({
          id: crypto.randomUUID(), folder, url, name: it.name || '', type: it.type || '',
          status: 'queued', attempts: 0, source: it.source === 'paste' ? 'paste' : 'scan', addedAt: Date.now()
        });
        added++;
      }
      return { added, inQueue, replaced, rejected, skipped: inQueue + rejected.length, folder, paused: s.settings.paused };
    });
    if (result.rejected.length) result.rejected.forEach(r => notifyDuplicate(r.name, r.reason));
    pump();
    return result;
  },

  // Used by the popup right after a scan, to tag files that are already downloaded.
  async checkDuplicates({ caseName, items }) {
    const s = await load();
    const folder = caseFolder(s.settings.rootFolder, caseName);
    const out = {};
    for (const it of items) {
      const v = await classify(s, folder, it);
      if (v) out[it.url] = v;
    }
    return out;
  },

  async setSettings({ settings }) {
    await withState(s => {
      const n = Number(settings.concurrency);
      if (n) s.settings.concurrency = Math.max(1, Math.min(16, Math.round(n)));
      const r = Number(settings.retries);
      if (settings.retries !== undefined && !Number.isNaN(r)) s.settings.retries = Math.max(0, Math.min(20, Math.round(r)));
      if (settings.rootFolder !== undefined) s.settings.rootFolder = safeName(settings.rootFolder, 'Case Downloads', MAX_ROOT);
      if (settings.keepAwake !== undefined) s.settings.keepAwake = !!settings.keepAwake;
      if (settings.hideBubble !== undefined) s.settings.hideBubble = !!settings.hideBubble;
      if (settings.autoClearDays !== undefined) {
        const d = Number(settings.autoClearDays);
        s.settings.autoClearDays = Number.isNaN(d) ? 30 : Math.max(0, Math.min(3650, Math.round(d)));
        pruneOldCases(s);
      }
    });
    pump();
    return load();
  },

  async setLastCase({ caseName }) {
    await withState(s => { s.lastCase = caseName; });
    return true;
  },

  // The main on/off switch. Off: nothing downloads, Capture mode and duplicate checks stop,
  // and downloads in progress are paused. On: everything carries on where it was.
  async setEnabled({ enabled }) {
    const ids = await withState(s => {
      s.settings.enabled = !!enabled;
      return s.jobs.filter(j => j.status === 'active' && j.downloadId != null).map(j => ({ id: j.downloadId }));
    });
    const st = await load();
    for (const { id } of ids) {
      if (!enabled) await chrome.downloads.pause(id).catch(() => {});
      else if (!st.settings.paused) await chrome.downloads.resume(id).catch(() => {});
    }
    if (enabled) {
      await withState(s => { for (const j of s.jobs) if (j.status === 'active') j.lastProgressAt = Date.now(); });
      pump();
    }
    return load();
  },

  async pause() {
    const ids = await withState(s => {
      s.settings.paused = true;
      s.settings.pauseReason = '';
      return s.jobs.filter(j => j.status === 'active' && j.downloadId != null).map(j => j.downloadId);
    });
    for (const id of ids) await chrome.downloads.pause(id).catch(() => {});
    return true;
  },

  async resume() {
    const ids = await withState(s => {
      s.settings.paused = false;
      s.settings.pauseReason = '';
      for (const j of s.jobs) if (j.status === 'active') j.lastProgressAt = Date.now();
      if (!s.settings.enabled) return []; // stays asleep until switched back on
      return s.jobs.filter(j => j.status === 'active' && j.downloadId != null).map(j => j.downloadId);
    });
    for (const id of ids) await chrome.downloads.resume(id).catch(() => {});
    pump();
    return true;
  },

  // "Download anyway" on a row that was rejected as already downloaded.
  async downloadAnyway({ jobId }) {
    const ok = await withState(s => {
      const j = s.jobs.find(x => x.id === jobId);
      if (!j || j.status !== 'duplicate' || !canRedownload(j)) return false;
      j.status = 'queued'; j.force = true; j.attempts = 0; j.notBefore = 0; j.error = ''; j.downloadId = null;
      return true;
    });
    pump();
    return ok;
  },

  async retryFailed({ folder }) {
    await withState(s => {
      for (const j of s.jobs) {
        if (folder && j.folder !== folder) continue;
        if ((j.status === 'failed' || j.status === 'canceled') && canRedownload(j)) {
          j.status = 'queued'; j.attempts = 0; j.notBefore = 0; j.downloadId = null;
        }
      }
    });
    pump();
    return true;
  },

  async cancelCase({ folder }) {
    const ids = await withState(s => {
      const out = [];
      for (const j of s.jobs) {
        if (j.folder !== folder) continue;
        if (j.status === 'active' && j.downloadId != null) out.push(j.downloadId);
        if (['queued', 'starting', 'active'].includes(j.status)) { j.status = 'canceled'; j.error = 'Canceled'; }
      }
      return out;
    });
    for (const id of ids) await chrome.downloads.cancel(id).catch(() => {});
    return true;
  },

  async clearCase({ folder }) {
    await withState(s => {
      s.jobs = s.jobs.filter(j => j.folder !== folder || ['queued', 'starting', 'active'].includes(j.status));
    });
    return true;
  },

  async setCapture({ active, caseName }) {
    return withState(s => {
      s.capture = active
        ? { active: true, caseName, folder: caseFolder(s.settings.rootFolder, caseName) }
        : { active: false, caseName: '', folder: '' };
      if (active) s.lastCase = caseName;
      return s.capture;
    });
  },

  async showFile({ downloadId }) {
    chrome.downloads.show(downloadId);
    return true;
  }
};

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const fn = handlers[msg && msg.type];
  if (!fn) return false;
  fn(msg).then(sendResponse, e => sendResponse({ error: String(e && e.message || e) }));
  return true;
});
