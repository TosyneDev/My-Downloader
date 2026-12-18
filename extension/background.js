// Case Downloader: background download engine.
// Keeps a queue of files, runs several at once, retries failures and
// routes every file into its case folder inside the Downloads folder.

importScripts('shared.js');

const DEFAULTS = {
  settings: { concurrency: 6, retries: 5, rootFolder: 'Case Downloads', paused: false },
  jobs: [],
  capture: { active: false, folder: '', caseName: '' },
  lastCase: ''
};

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

// ---------- routing files into the case folder ----------

// Filled just before a download starts, read when Chrome picks the file name.
const routeByUrl = new Map();
const routeById = new Map();

function baseName(path) {
  return String(path || '').split(/[\\/]/).pop();
}

chrome.downloads.onDeterminingFilename.addListener((item, suggest) => {
  const folder = routeById.get(item.id) || routeByUrl.get(normalizeUrl(item.url));
  const name = safeName(baseName(item.filename), 'file');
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
        addedAt: Date.now(), startedAt: Date.now()
      });
    });
    return;
  }
  suggest();
});

// ---------- the queue ----------

let pumpTimer = null;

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
      }
    });
  } catch (e) {
    await withState(s => {
      const j = s.jobs.find(x => x.id === job.id);
      if (j) failOrRetry(j, s.settings, String(e && e.message || e));
    });
  } finally {
    setTimeout(() => routeByUrl.delete(normalizeUrl(job.url)), 60000);
  }
}

function backoffMs(attempts) {
  return Math.min(60000, 2000 * Math.pow(2, attempts - 1));
}

function failOrRetry(j, settings, error) {
  j.attempts = (j.attempts || 0) + 1;
  j.error = error;
  j.downloadId = null;
  if (j.attempts <= settings.retries) {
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

// ---------- reacting to download progress ----------

chrome.downloads.onChanged.addListener(async delta => {
  if (!delta.state) return;
  const state = delta.state.current;
  if (state !== 'complete' && state !== 'interrupted') return;

  const [item] = await chrome.downloads.search({ id: delta.id });
  let resumeId = null;

  await withState(s => {
    let j = s.jobs.find(x => x.downloadId === delta.id);
    if (!j && item) {
      // The download finished before we stored its id.
      j = s.jobs.find(x => x.status === 'starting' && normalizeUrl(x.url) === normalizeUrl(item.url));
    }
    if (!j) return;
    j.downloadId = delta.id;

    if (state === 'complete') {
      j.status = 'done';
      j.error = '';
      j.doneAt = Date.now();
      if (item) {
        j.savedAs = item.filename;
        j.bytes = item.fileSize || item.bytesReceived || 0;
      }
      return;
    }

    const error = (delta.error && delta.error.current) || (item && item.error) || 'INTERRUPTED';
    if (error === 'USER_CANCELED') {
      j.status = 'canceled';
      j.error = 'Canceled';
      return;
    }
    if (j.source === 'capture') {
      j.status = 'failed';
      j.error = error + ' (started by the portal; download it again from the page)';
      return;
    }
    if (item && item.canResume && (j.attempts || 0) < s.settings.retries) {
      j.attempts = (j.attempts || 0) + 1;
      j.error = error + ' (resuming)';
      resumeId = delta.id;
      return;
    }
    failOrRetry(j, s.settings, error);
  });

  if (resumeId !== null) {
    setTimeout(() => {
      chrome.downloads.resume(resumeId).catch(async () => {
        await withState(s => {
          const j = s.jobs.find(x => x.downloadId === resumeId);
          if (j) failOrRetry(j, s.settings, 'Could not resume');
        });
        pump();
      });
    }, 3000);
  }
  pump();
});

// ---------- watchdog: fixes anything missed while the worker was asleep ----------

async function reconcile() {
  const s = await load();
  const active = s.jobs.filter(j => j.status === 'active' && j.downloadId != null);
  const found = {};
  for (const j of active) {
    const [item] = await chrome.downloads.search({ id: j.downloadId });
    found[j.downloadId] = item || null;
  }
  await withState(st => {
    const now = Date.now();
    for (const j of st.jobs) {
      if (j.status === 'starting' && now - (j.startingAt || 0) > 60000) {
        j.status = 'queued';
      }
      if (j.status !== 'active' || j.downloadId == null || !(j.downloadId in found)) continue;
      const item = found[j.downloadId];
      if (!item) failOrRetry(j, st.settings, 'Download disappeared');
      else if (item.state === 'complete') {
        j.status = 'done';
        j.savedAs = item.filename;
        j.bytes = item.fileSize || item.bytesReceived || 0;
      } else if (item.state === 'interrupted') {
        if (item.error === 'USER_CANCELED') { j.status = 'canceled'; j.error = 'Canceled'; }
        else failOrRetry(j, st.settings, item.error || 'INTERRUPTED');
      }
    }
  });
  await pump();
}

chrome.alarms.create('watchdog', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(a => { if (a.name === 'watchdog') reconcile(); });
chrome.runtime.onStartup.addListener(reconcile);
chrome.runtime.onInstalled.addListener(reconcile);

// ---------- messages from the popup and dashboard ----------

const handlers = {
  async getState() {
    return load();
  },

  async addJobs({ caseName, items }) {
    const result = await withState(s => {
      const folder = caseFolder(s.settings.rootFolder, caseName);
      s.lastCase = caseName;
      const known = new Set(
        s.jobs.filter(j => j.folder === folder && j.status !== 'failed' && j.status !== 'canceled')
          .map(j => normalizeUrl(j.url))
      );
      let added = 0, skipped = 0;
      for (const it of items) {
        const url = normalizeUrl(it.url);
        if (known.has(url)) { skipped++; continue; }
        // A failed or canceled copy of the same file is replaced by the new one.
        s.jobs = s.jobs.filter(j => !(j.folder === folder && normalizeUrl(j.url) === url));
        known.add(url);
        s.jobs.push({
          id: crypto.randomUUID(), folder, url, name: it.name || '', type: it.type || '',
          status: 'queued', attempts: 0, source: 'scan', addedAt: Date.now()
        });
        added++;
      }
      return { added, skipped, folder };
    });
    pump();
    return result;
  },

  async setSettings({ settings }) {
    await withState(s => {
      const n = Number(settings.concurrency);
      if (n) s.settings.concurrency = Math.max(1, Math.min(16, Math.round(n)));
      const r = Number(settings.retries);
      if (!Number.isNaN(r) && settings.retries !== undefined) s.settings.retries = Math.max(0, Math.min(20, Math.round(r)));
      if (settings.rootFolder !== undefined) s.settings.rootFolder = safeName(settings.rootFolder, 'Case Downloads');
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
      return s.jobs.filter(j => j.status === 'active' && j.downloadId != null && j.source !== 'capture').map(j => j.downloadId);
    });
    for (const id of ids) await chrome.downloads.pause(id).catch(() => {});
    return true;
  },

  async resume() {
    const ids = await withState(s => {
      s.settings.paused = false;
      return s.jobs.filter(j => j.status === 'active' && j.downloadId != null).map(j => j.downloadId);
    });
    for (const id of ids) await chrome.downloads.resume(id).catch(() => {});
    pump();
    return true;
  },

  async retryFailed({ folder }) {
    await withState(s => {
      for (const j of s.jobs) {
        if ((folder && j.folder !== folder) || j.source === 'capture') continue;
        if (j.status === 'failed' || j.status === 'canceled') {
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
