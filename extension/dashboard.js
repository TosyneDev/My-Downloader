const $ = id => document.getElementById(id);
const send = msg => chrome.runtime.sendMessage(msg);

// Each case gets its own line colour, like a metro map.
const LINE_COLORS = ['var(--blue)', 'var(--red)', 'var(--green)', 'var(--amber)', 'var(--violet)'];

// The stations on each case's track, in order.
const STATIONS = [
  { key: 'done', label: 'Done', color: 'var(--green)' },
  { key: 'active', label: 'Downloading', color: 'var(--blue)' },
  { key: 'queued', label: 'Waiting', color: 'var(--wait)' },
  { key: 'failed', label: 'Failed', color: 'var(--red)' },
  { key: 'duplicate', label: 'Already downloaded', color: 'var(--amber)' }
];
const STATUS_LABEL = {
  queued: 'Waiting', starting: 'Starting', active: 'Downloading', done: 'Done',
  failed: 'Failed', canceled: 'Canceled', duplicate: 'Already downloaded'
};
const STATUS_COLOR = {
  queued: 'var(--wait)', starting: 'var(--blue)', active: 'var(--blue)', done: 'var(--green)',
  failed: 'var(--red)', canceled: 'var(--red)', duplicate: 'var(--amber)'
};

let state = null;
let selected = localStorage.getItem('selectedCase') || '';
let stationFilter = '';
let fileSearch = '';
let typeFilter = '';
let settingsLoaded = false;
const lastBytes = new Map(); // downloadId -> { bytes, time } for speed
const speeds = new Map();    // downloadId -> bytes per second

function esc(v) {
  return String(v == null ? '' : v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function stationOf(status) {
  if (status === 'starting') return 'active';
  if (status === 'canceled') return 'failed';
  return status;
}

function fileName(j) {
  return j.savedAs ? j.savedAs.split(/[\\/]/).pop() : (j.name || j.url);
}

function fileType(j) {
  const m = fileName(j).toLowerCase().match(/\.([a-z0-9]{1,5})$/);
  const ext = m ? m[1] : '';
  if (/^(mp4|mov|avi|wmv|mkv|m4v|mpg|mpeg|asf|ts|mts|m2ts|3gp|flv|webm|avc|g64|g64x|dav|h264|264|mxf|vob)$/.test(ext)) return 'Video';
  if (/^(mp3|wav|m4a|aac|wma|ogg|flac|amr|opus)$/.test(ext)) return 'Audio';
  if (/^(pdf|doc|docx|xls|xlsx|csv|txt|rtf|srt|vtt|ppt|pptx)$/.test(ext)) return 'Document';
  if (/^(jpg|jpeg|png|gif|bmp|tif|tiff|heic|webp)$/.test(ext)) return 'Image';
  if (/^(zip|rar|7z|tar|gz)$/.test(ext)) return 'Archive';
  return 'Other';
}

function duration(sec) {
  if (!isFinite(sec) || sec <= 0) return '';
  if (sec < 60) return 'under a minute';
  const m = Math.round(sec / 60);
  if (m < 60) return m + ' min';
  return Math.floor(m / 60) + ' h ' + (m % 60) + ' min';
}

// Summarise one case: counts per station, bytes, live speed, time left.
function summarise(folder, jobs, live) {
  const c = { done: 0, active: 0, queued: 0, failed: 0, duplicate: 0 };
  let doneBytes = 0, liveBytes = 0, speed = 0;
  for (const j of jobs) {
    c[stationOf(j.status)]++;
    if (j.status === 'done') doneBytes += j.bytes || 0;
    const item = live.get(j.downloadId);
    if (j.status === 'active' && item) {
      liveBytes += item.bytesReceived;
      speed += speeds.get(item.id) || 0;
    }
  }
  const total = jobs.length - c.duplicate; // rejected duplicates are not work to do
  const pct = total ? Math.floor((c.done / total) * 100) : 0;
  const avg = c.done ? doneBytes / c.done : 0;
  const left = avg && speed ? ((c.queued + c.active) * avg - liveBytes) / speed : 0;
  return { folder, jobs, c, total, pct, doneBytes, liveBytes, speed, left };
}

async function refresh() {
  state = await send({ type: 'getState' });
  const s = state.settings;

  if (!settingsLoaded) {
    $('concurrency').value = s.concurrency;
    $('retries').value = s.retries;
    $('rootFolder').value = s.rootFolder;
    $('keepAwake').checked = s.keepAwake;
    $('hideBubble').checked = s.hideBubble;
    $('autoClearDays').value = s.autoClearDays;
    settingsLoaded = true;
  }
  $('power').checked = s.enabled;
  $('powerText').textContent = s.enabled ? 'On' : 'Off';
  $('pauseResume').textContent = s.paused ? 'Resume all' : 'Pause all';
  $('pauseResume').className = s.paused ? 'go' : '';
  $('pauseResume').disabled = !s.enabled;

  // Live progress of running downloads, and speed from the change since last second.
  const live = new Map();
  const now = Date.now();
  for (const j of state.jobs) {
    if (j.status !== 'active' || j.downloadId == null) continue;
    const [item] = await chrome.downloads.search({ id: j.downloadId });
    if (!item) continue;
    live.set(item.id, item);
    const prev = lastBytes.get(item.id);
    if (prev && now > prev.time) speeds.set(item.id, Math.max(0, (item.bytesReceived - prev.bytes) / ((now - prev.time) / 1000)));
    lastBytes.set(item.id, { bytes: item.bytesReceived, time: now });
  }

  // Group jobs by case folder, newest case first.
  const groups = new Map();
  for (const j of state.jobs) {
    if (!groups.has(j.folder)) groups.set(j.folder, []);
    groups.get(j.folder).push(j);
  }
  const folders = Array.from(groups.keys());
  const cases = folders.slice().reverse().map(f => summarise(f, groups.get(f), live));
  const colorOf = folder => LINE_COLORS[folders.indexOf(folder) % LINE_COLORS.length];

  renderLive(cases);
  renderBanners();

  const empty = !cases.length;
  $('empty').hidden = !empty;
  $('layout').hidden = empty;
  if (empty) return;

  if (!cases.some(c => c.folder === selected)) selected = cases[0].folder;
  renderRail(cases, colorOf);
  renderDetail(cases.find(c => c.folder === selected), colorOf(selected), live);
}

function renderLive(cases) {
  const done = cases.reduce((n, c) => n + c.c.done, 0);
  const total = cases.reduce((n, c) => n + c.total, 0);
  const speed = cases.reduce((n, c) => n + c.speed, 0);
  $('live').innerHTML = total
    ? '<span><b>' + done + '</b> of ' + total + ' files</span>' + (speed ? '<span><b>' + esc(formatBytes(speed)) + '/s</b></span>' : '')
    : '';
}

function renderBanners() {
  const s = state.settings;
  const out = [];
  if (!s.enabled) {
    out.push('<div class="banner off">Case Downloader is switched off. Nothing downloads, and your normal downloads are left alone. ' +
      '<button class="go" data-act="on">Switch on</button></div>');
  } else {
    if (s.pauseReason) out.push('<div class="banner error">' + esc(s.pauseReason) + '</div>');
    else if (s.paused) out.push('<div class="banner paused">Paused. Press "Resume all" to carry on.</div>');
    if (state.capture.active) {
      out.push('<div class="banner capture"><span class="dot" style="--c:var(--green)"></span>Capture mode is on: every download goes into ' +
        esc('Downloads/' + state.capture.folder) + '. <button data-act="capture-off">Turn off</button></div>');
    }
  }
  const html = out.join('');
  if ($('banners').dataset.html !== html) {
    $('banners').innerHTML = html;
    $('banners').dataset.html = html;
  }
}

function renderRail(cases, colorOf) {
  const q = $('caseSearch').value.trim().toLowerCase();
  $('caseCount').textContent = cases.length === 1 ? '1 case' : cases.length + ' cases';
  $('caseList').innerHTML = cases
    .filter(c => !q || c.folder.toLowerCase().includes(q))
    .map(c => {
      const name = c.folder.split('/').pop();
      const busy = c.c.active + c.c.queued;
      const sub = c.c.failed ? c.c.failed + ' failed' : busy ? busy + ' to go' : c.total ? 'Complete' : 'Nothing to download';
      return '<li class="case-item' + (c.folder === selected ? ' on' : '') + '" data-folder="' + esc(c.folder) + '" style="--c:' + colorOf(c.folder) + '" tabindex="0">' +
        '<span class="stripe"></span><span class="nm">' + esc(name) + '</span><span class="pc">' + c.pct + '%</span>' +
        '<span class="sub">' + (c.c.failed ? '<span class="flag"></span>' : '') + esc(sub) +
        '<span class="mini"><i style="width:' + c.pct + '%"></i></span></span></li>';
    }).join('');
}

function renderDetail(c, color, live) {
  const name = c.folder.split('/').pop();
  const complete = c.total && c.c.done === c.total;
  const doneJob = c.jobs.find(j => j.status === 'done' && j.downloadId != null);
  const fixable = c.jobs.filter(j => j.status === 'failed' || j.status === 'canceled').length;
  const running = c.c.active + c.c.queued;

  const actions = [
    doneJob ? '<button data-act="open" data-id="' + doneJob.downloadId + '">Open folder</button>' : '',
    fixable ? '<button class="go" data-act="retry">Retry failed (' + fixable + ')</button>' : '',
    '<button data-act="csv">Report (CSV)</button>',
    running ? '<button class="danger" data-act="cancel">Cancel</button>' : '',
    !running ? '<button data-act="clear">Remove from list</button>' : ''
  ].join('');

  const facts = [
    [c.c.done + ' / ' + c.total, 'files done'],
    [formatBytes(c.doneBytes + c.liveBytes), 'saved'],
    c.speed ? [formatBytes(c.speed) + '/s', 'speed'] : null,
    c.left ? [duration(c.left), 'left, roughly'] : null
  ].filter(Boolean).map(([b, s]) => '<div><b>' + esc(b) + '</b><span>' + esc(s) + '</span></div>').join('');

  const totalForTrack = Math.max(1, c.total);
  const track = ['done', 'active', 'failed'].map(k => {
    const col = STATIONS.find(x => x.key === k).color;
    return '<i style="width:' + (c.c[k] / totalForTrack * 100) + '%;background:' + col + '"></i>';
  }).join('');

  const stations = STATIONS.map(st => {
    const n = c.c[st.key];
    return '<button class="station' + (stationFilter === st.key ? ' on' : '') + (n ? '' : ' zero') + '" data-station="' + st.key + '">' +
      '<span class="dot" style="--c:' + st.color + '"></span><span><b>' + n + '</b>' + st.label + '</span></button>';
  }).join('');

  // File rows, filtered by station, search and type.
  const q = fileSearch.toLowerCase();
  const order = { active: 0, starting: 0, failed: 1, canceled: 1, queued: 2, duplicate: 3, done: 4 };
  const rows = c.jobs
    .filter(j => !stationFilter || stationOf(j.status) === stationFilter)
    .filter(j => !q || fileName(j).toLowerCase().includes(q))
    .filter(j => !typeFilter || fileType(j) === typeFilter)
    .sort((a, b) => order[a.status] - order[b.status]);
  const shown = rows.slice(0, 500);

  const body = shown.map(j => {
    const item = live.get(j.downloadId);
    let progress = '';
    if (j.status === 'active' && item) {
      const pct = item.totalBytes > 0 ? Math.floor(item.bytesReceived / item.totalBytes * 100) : 0;
      const sp = speeds.get(item.id);
      progress = '<div class="prog"><span class="mini"><i style="width:' + pct + '%"></i></span><span class="num">' +
        esc(formatBytes(item.bytesReceived)) + (sp ? ' · ' + esc(formatBytes(sp)) + '/s' : '') + (item.paused ? ' · paused' : '') + '</span></div>';
    } else if (j.status === 'done') {
      progress = esc(formatBytes(j.bytes || 0));
    }
    let note = j.status === 'done' ? '' : (j.error || '') + (j.attempts && j.status !== 'duplicate' ? ' (attempt ' + j.attempts + ')' : '');
    if (j.status === 'duplicate' && j.rejectCount > 1) note += ' (rejected ' + j.rejectCount + ' times)';
    const act = j.status === 'duplicate' && /^https?:/i.test(j.url || '')
      ? '<button class="link" data-act="anyway" data-job="' + esc(j.id) + '" title="Use this if you deleted or moved the file">Download anyway</button>' : '';
    return '<tr><td class="name" title="' + esc(j.url) + '">' + esc(fileName(j)) + '</td>' +
      '<td><span class="pill st-' + j.status + '"><span class="dot" style="--c:' + STATUS_COLOR[j.status] + '"></span>' + STATUS_LABEL[j.status] + '</span></td>' +
      '<td class="num">' + progress + '</td><td class="nt">' + esc(note) + '</td><td>' + act + '</td></tr>';
  }).join('') || '<tr class="empty-row"><td colspan="5">No files match.</td></tr>';

  const types = Array.from(new Set(c.jobs.map(fileType))).sort();

  // Rebuild the header only when it changes, so the search box keeps focus.
  const headKey = [c.folder, actions, types.join()].join('|');
  const d = $('detail');
  if (d.dataset.head !== headKey) {
    d.dataset.head = headKey;
    d.innerHTML =
      '<div class="case-head"><div><p class="path">' + esc('Downloads/' + c.folder) + '</p><h2>' + esc(name) + '</h2></div>' +
      '<div class="actions">' + actions + '</div></div>' +
      '<div class="hero"><div class="hero-top"><div class="big" id="bigPct"></div><div class="hero-facts" id="facts"></div>' +
      '<div class="done-msg" id="doneMsg"></div></div><div class="track" id="track"></div><div class="stations" id="stations"></div></div>' +
      '<div class="files-bar"><h3>Files</h3><input id="fileSearch" type="search" placeholder="Search file names">' +
      '<select id="typeFilter"><option value="">All types</option>' + types.map(t => '<option' + (t === typeFilter ? ' selected' : '') + '>' + t + '</option>').join('') + '</select></div>' +
      '<div class="table-wrap"><table class="files"><thead><tr><th>File</th><th>Status</th><th>Progress</th><th>Note</th><th></th></tr></thead><tbody id="rows"></tbody></table></div>' +
      '<p class="muted" id="more"></p>';
    $('fileSearch').value = fileSearch;
    $('fileSearch').oninput = e => { fileSearch = e.target.value; refresh(); };
    $('typeFilter').onchange = e => { typeFilter = e.target.value; refresh(); };
  }
  $('bigPct').innerHTML = c.pct + '<small>%</small>';
  $('facts').innerHTML = facts;
  $('doneMsg').innerHTML = complete && !c.c.failed ? '<span class="dot" style="--c:var(--green)"></span>All files complete' : '';
  $('track').innerHTML = track;
  $('stations').innerHTML = stations;
  $('rows').innerHTML = body;
  $('more').textContent = rows.length > shown.length ? 'Showing the first 500 of ' + rows.length + ' files. Use search to narrow it down.' : '';
}

function exportCsv(folder) {
  const jobs = state.jobs.filter(j => j.folder === folder);
  const q = v => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
  const rows = [['File', 'Status', 'Size (bytes)', 'Saved as', 'Note', 'Attempts', 'URL']];
  jobs.forEach(j => rows.push([fileName(j), STATUS_LABEL[j.status] || j.status, j.bytes || '', j.savedAs || '', j.error || '', j.attempts || 0, j.url]));
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([rows.map(r => r.map(q).join(',')).join('\r\n')], { type: 'text/csv' }));
  a.download = folder.split('/').pop() + ' - download report.csv';
  a.click();
}

// ---------- events ----------

$('caseList').addEventListener('click', e => {
  const li = e.target.closest('.case-item');
  if (!li) return;
  selected = li.dataset.folder;
  localStorage.setItem('selectedCase', selected);
  stationFilter = '';
  refresh();
});
$('caseList').addEventListener('keydown', e => {
  if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.target.click(); }
});
$('caseSearch').addEventListener('input', refresh);

document.addEventListener('click', async e => {
  const st = e.target.closest('[data-station]');
  if (st) {
    stationFilter = stationFilter === st.dataset.station ? '' : st.dataset.station;
    refresh();
    return;
  }
  const b = e.target.closest('[data-act]');
  if (!b) return;
  const act = b.dataset.act;
  if (act === 'open') await send({ type: 'showFile', downloadId: Number(b.dataset.id) });
  if (act === 'retry') await send({ type: 'retryFailed', folder: selected });
  if (act === 'csv') exportCsv(selected);
  if (act === 'cancel' && confirm('Cancel the remaining downloads in this case?')) await send({ type: 'cancelCase', folder: selected });
  if (act === 'clear') await send({ type: 'clearCase', folder: selected });
  if (act === 'anyway') await send({ type: 'downloadAnyway', jobId: b.dataset.job });
  if (act === 'on') await send({ type: 'setEnabled', enabled: true });
  if (act === 'capture-off') await send({ type: 'setCapture', active: false });
  refresh();
});

$('power').addEventListener('change', async () => {
  await send({ type: 'setEnabled', enabled: $('power').checked });
  refresh();
});

$('pauseResume').onclick = async () => {
  await send({ type: state.settings.paused ? 'resume' : 'pause' });
  refresh();
};

$('settingsBtn').onclick = () => {
  const open = $('settings').hidden;
  $('settings').hidden = !open;
  $('settingsBtn').setAttribute('aria-expanded', String(open));
};

$('saveSettings').onclick = async () => {
  await send({ type: 'setSettings', settings: {
    concurrency: $('concurrency').value, retries: $('retries').value, rootFolder: $('rootFolder').value,
    keepAwake: $('keepAwake').checked, hideBubble: $('hideBubble').checked, autoClearDays: $('autoClearDays').value
  } });
  settingsLoaded = false;
  $('settings').hidden = true;
  $('settingsBtn').setAttribute('aria-expanded', 'false');
  refresh();
};

refresh();
setInterval(refresh, 1000);
