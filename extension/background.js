// Case Downloader: background download engine.
// Keeps a queue of files, runs several at once, retries failures and
// routes every file into its case folder inside the Downloads folder.

importScripts('shared.js');

const DEFAULTS = {
  settings: {
    concurrency: 6, retries: 5, rootFolder: 'Case Downloads', paused: false, pauseReason: '',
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

async function load() {
  const s = await chrome.storage.local.get(Object.keys(DEFAULTS));
  return {
    settings: { ...DEFAULTS.settings, ...(s.settings || {}) },
    jobs: s.jobs || [],
    capture: { ...DEFAULTS.capture, ...(s.capture || {}) },
    lastCase: s.lastCase || ''
  };
}

async function save(s) {
  captureCache = { active: s.capture.active, folder: s.capture.folder };
  await chrome.storage.local.set(s);
  updateBusy(s);
}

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

load().then(s => { captureCache = { active: s.capture.active, folder: s.capture.folder }; });

// ---------- while downloading: keep the computer awake and hide Chrome's download pop-up ----------

let busyState = null;
function updateBusy(s) {
  const busy = !s.settings.paused && s.jobs.some(j => ['queued', 'starting', 'active'].includes(j.status));
  const key = busy + '|' + s.settings.keepAwake + '|' + s.settings.hideBubble;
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
}

// ---------- routing files into the case folder ----------

// Filled just before a download starts, read when Chrome picks the file name.
const routeByUrl = new Map();
const routeById = new Map();

function baseName(path) {
  return String(path || '').split(/[\\/]/).pop();
}

chrome.downloads.onDeterminingFilename.addListener((item, suggest) => {
  const folder = routeById.get(item.id) || routeByUrl.get(normalizeUrl(item.url));
  const name = safeName(baseName(item.filename), 'file', MAX_FILE);
  if (folder) {
    suggest({ filename: folder + '/' + name, conflictAction: 'uniquify' });
    return;
  }
  if (captureCache.active && captureCache.folder && item.byExtensionId !== chrome.runtime.id) {
    // Capture mode: a download the portal started itself goes into the case folder too.
    const capFolder = captureCache.folder;
    suggest({ filename: capFolder + '/' + name, conflictAction: 'uniquify' });
    withState(s => {
      if (s.jobs.some(j => j.downloadId === item.id)) return;
      s.jobs.push({
        id: crypto.randomUUID(), folder: capFolder, url: item.url, name,
        status: 'active', downloadId: item.id, attempts: 0, source: 'capture',
        addedAt: Date.now(), startedAt: Date.now(), lastProgressAt: Date.now()
      });
    });
    return;
  }
  suggest();
});

// ---------- the queue ----------

let pumpTimer = null;

function canRedownload(j) {
  return /^https?:/i.test(j.url || '');
}

async function pump() {
  const picks = await withState(s => {
    if (s.settings.paused) return [];
    const now = Date.now();
    const running = s.jobs.filter(j => j.status === 'active' || j.status === 'starting').length;
    let slots = Math.max(0, s.settings.concurrency - running);
    const out = [];
    for (const j of s.jobs) {
      if (slots <= 0) break;
      if (j.status === 'queued' && (!j.notBefore || j.notBefore <= now)) {
        j.status = 'starting';
        j.startingAt = now;
        out.push({ id: j.id, url: j.url, folder: j.folder });
        slots--;
      }
    }
    return out;
  });

  await Promise.all(picks.map(startJob));
  await scheduleNextPump();
}

async function startJob(job) {
  routeByUrl.set(normalizeUrl(job.url), job.folder);
  try {
    const downloadId = await chrome.downloads.download({ url: job.url, saveAs: false, conflictAction: 'uniquify' });
    routeById.set(downloadId, job.folder);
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
    setTimeout(() => routeByUrl.delete(normalizeUrl(job.url)), 60000);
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
  if (waiting.length && !s.settings.paused) {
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
  const actions = [];

  await withState(s => {
    let j = s.jobs.find(x => x.downloadId === delta.id);
    if (!j && item) {
      // The download finished before we stored its id.
      j = s.jobs.find(x => x.status === 'starting' && normalizeUrl(x.url) === normalizeUrl(item.url));
    }
    if (!j || j.status === 'canceled') return;
    j.downloadId = delta.id;

    if (state === 'complete') {
      if (item && isHtmlInsteadOfFile(item, j)) {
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
    for (const j of st.jobs) {
      if (j.status === 'starting' && now - (j.startingAt || 0) > 60000) j.status = 'queued';
      if (j.status !== 'active' || j.downloadId == null || !(j.downloadId in found)) continue;
      const item = found[j.downloadId];
      const id = j.downloadId;
      if (!item) {
        failOrRetry(j, st, 'NETWORK_FAILED');
      } else if (item.state === 'complete') {
        if (isHtmlInsteadOfFile(item, j)) {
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
      } else if (item.state === 'in_progress' && !item.paused && !st.settings.paused) {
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

const handlers = {
  async getState() {
    return load();
  },

  async addJobs({ caseName, items }) {
    // Files that are already finished and still on disk in this case folder.
    const s0 = await load();
    const folder0 = caseFolder(s0.settings.rootFolder, caseName);
    const onDisk = new Set();
    const finished = await chrome.downloads.search({ state: 'complete', limit: 0 });
    for (const d of finished) {
      if (d.exists === false) continue;
      const path = String(d.filename || '').replace(/\\/g, '/');
      if (path.includes('/' + folder0 + '/')) onDisk.add(normalizeUrl(d.url));
    }

    const result = await withState(s => {
      const folder = caseFolder(s.settings.rootFolder, caseName);
      s.lastCase = caseName;
      const caseJobs = s.jobs.filter(j => j.folder === folder);
      const live = caseJobs.filter(j => !['failed', 'canceled'].includes(j.status));
      const knownUrls = new Set(live.map(j => normalizeUrl(j.url)));
      const knownNames = new Set(live.map(j => fileKey(j.name)).filter(Boolean));
      let added = 0, skipped = 0, replaced = 0;
      for (const it of items) {
        const url = normalizeUrl(it.url);
        const key = fileKey(it.name);
        // Same link, same file name (portals often give a new link each visit), or already on disk.
        if (knownUrls.has(url) || (key && knownNames.has(key)) || onDisk.has(url)) { skipped++; continue; }
        // A failed or canceled copy of this file is replaced by the fresh link.
        const before = s.jobs.length;
        s.jobs = s.jobs.filter(j => !(j.folder === folder && ['failed', 'canceled'].includes(j.status) &&
          (normalizeUrl(j.url) === url || (key && fileKey(j.name) === key))));
        if (s.jobs.length < before) replaced++;
        knownUrls.add(url);
        if (key) knownNames.add(key);
        s.jobs.push({
          id: crypto.randomUUID(), folder, url, name: it.name || '', type: it.type || '',
          status: 'queued', attempts: 0, source: it.source === 'paste' ? 'paste' : 'scan', addedAt: Date.now()
        });
        added++;
      }
      return { added, skipped, replaced, folder, paused: s.settings.paused };
    });
    pump();
    return result;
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
    });
    pump();
    return load();
  },

  async setLastCase({ caseName }) {
    await withState(s => { s.lastCase = caseName; });
    return true;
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
      return s.jobs.filter(j => j.status === 'active' && j.downloadId != null).map(j => j.downloadId);
    });
    for (const id of ids) await chrome.downloads.resume(id).catch(() => {});
    pump();
    return true;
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
