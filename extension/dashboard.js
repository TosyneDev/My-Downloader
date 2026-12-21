const $ = id => document.getElementById(id);
const send = msg => chrome.runtime.sendMessage(msg);

let state = null;
let settingsLoaded = false;
const openDetails = new Set();
const lastBytes = new Map(); // downloadId -> {bytes, time} for speed

const STATUS_LABEL = {
  queued: 'Waiting', starting: 'Starting', active: 'Downloading', done: 'Done',
  failed: 'Failed', canceled: 'Canceled', duplicate: 'Already downloaded'
};

async function refresh() {
  state = await send({ type: 'getState' });
  if (!settingsLoaded) {
    $('concurrency').value = state.settings.concurrency;
    $('retries').value = state.settings.retries;
    $('rootFolder').value = state.settings.rootFolder;
    $('keepAwake').checked = state.settings.keepAwake;
    $('hideBubble').checked = state.settings.hideBubble;
    settingsLoaded = true;
  }
  $('pauseResume').textContent = state.settings.paused ? 'Resume all' : 'Pause all';
  $('pauseResume').className = state.settings.paused ? 'primary' : '';

  // Live progress of running downloads.
  const activeIds = state.jobs.filter(j => j.status === 'active' && j.downloadId != null).map(j => j.downloadId);
  const live = new Map();
  for (const id of activeIds) {
    const [item] = await chrome.downloads.search({ id });
    if (item) live.set(id, item);
  }

  const banners = $('banners');
  banners.innerHTML = '';
  if (state.capture.active) {
    const b = document.createElement('div');
    b.className = 'banner capture';
    b.textContent = 'Capture mode is ON: every download goes into Downloads/' + state.capture.folder +
      '. Turn it off in the extension popup when you are done.';
    banners.appendChild(b);
  }
  if (state.settings.paused) {
    const b = document.createElement('div');
    b.className = 'banner paused';
    b.textContent = state.settings.pauseReason || 'Paused. Press "Resume all" to continue.';
    if (state.settings.pauseReason) b.style.borderColor = 'var(--bad)';
    banners.appendChild(b);
  }

  const groups = new Map();
  state.jobs.forEach(j => {
    if (!groups.has(j.folder)) groups.set(j.folder, []);
    groups.get(j.folder).push(j);
  });

  let totalSpeed = 0;
  const casesEl = $('cases');
  casesEl.innerHTML = '';
  if (!groups.size) {
    casesEl.innerHTML = '<div class="empty">No downloads yet. Open a portal page, click the extension icon, type a case name and press "Scan this page".</div>';
  }

  Array.from(groups.entries()).reverse().forEach(([folder, jobs]) => {
    const c = { queued: 0, starting: 0, active: 0, done: 0, failed: 0, canceled: 0, duplicate: 0 };
    let doneBytes = 0, liveBytes = 0, liveTotal = 0, speed = 0;
    jobs.forEach(j => {
      c[j.status] = (c[j.status] || 0) + 1;
      if (j.status === 'done') doneBytes += j.bytes || 0;
      const item = live.get(j.downloadId);
      if (j.status === 'active' && item) {
        liveBytes += item.bytesReceived;
        liveTotal += item.totalBytes > 0 ? item.totalBytes : 0;
        const prev = lastBytes.get(item.id);
        const now = Date.now();
        if (prev && now > prev.time) {
          j._speed = Math.max(0, (item.bytesReceived - prev.bytes) / ((now - prev.time) / 1000));
          speed += j._speed;
        }
        lastBytes.set(item.id, { bytes: item.bytesReceived, time: now });
        j._item = item;
      }
    });
    totalSpeed += speed;
    const total = jobs.length - c.duplicate; // rejected duplicates are not work to do
    const finished = c.done + c.failed + c.canceled;
    const pct = total ? Math.round((c.done / total) * 100) : 0;

    const box = document.createElement('div');
    box.className = 'case';

    const head = document.createElement('div');
    head.className = 'case-head';
    const title = document.createElement('h2');
    title.textContent = folder.split('/').pop();
    const actions = document.createElement('div');
    actions.className = 'actions';
    const doneJob = jobs.find(j => j.status === 'done' && j.downloadId != null);
    if (doneJob) actions.appendChild(btn('Open folder', () => send({ type: 'showFile', downloadId: doneJob.downloadId })));
    if (c.failed + c.canceled) actions.appendChild(btn('Retry failed (' + (c.failed + c.canceled) + ')', () => send({ type: 'retryFailed', folder }), 'primary'));
    actions.appendChild(btn('Report (CSV)', () => exportCsv(folder, jobs)));
    if (finished < total) actions.appendChild(btn('Cancel', () => {
      if (confirm('Cancel the remaining downloads in this case?')) send({ type: 'cancelCase', folder });
    }, 'danger'));
    if (finished === total) actions.appendChild(btn('Remove from list', () => send({ type: 'clearCase', folder })));
    head.append(title, actions);

    const path = document.createElement('div');
    path.className = 'stats';
    path.textContent = 'Downloads/' + folder;

    const bar = document.createElement('div');
    bar.className = 'bar';
    const fill = document.createElement('div');
    fill.style.width = pct + '%';
    if (c.failed) fill.style.background = c.done ? 'var(--ok)' : 'var(--bad)';
    bar.appendChild(fill);

    const stats = document.createElement('div');
    stats.className = 'stats';
    const parts = [c.done + ' of ' + total + ' done'];
    if (c.active + c.starting) parts.push((c.active + c.starting) + ' downloading');
    if (c.queued) parts.push(c.queued + ' waiting');
    if (c.failed) parts.push(c.failed + ' failed');
    if (c.canceled) parts.push(c.canceled + ' canceled');
    if (c.duplicate) parts.push(c.duplicate + ' rejected (already downloaded)');
    parts.push(formatBytes(doneBytes + liveBytes) + ' saved');
    if (speed) parts.push(formatBytes(speed) + '/s');
    if (total && finished === total && !c.failed && !c.canceled) parts.push('ALL FILES COMPLETE');
    stats.textContent = parts.join('  ·  ');

    const det = document.createElement('details');
    if (openDetails.has(folder) || (c.failed && !openDetails.has('closed:' + folder))) det.open = true;
    det.addEventListener('toggle', () => {
      if (det.open) { openDetails.add(folder); openDetails.delete('closed:' + folder); }
      else { openDetails.delete(folder); openDetails.add('closed:' + folder); }
    });
    const sum = document.createElement('summary');
    sum.textContent = 'Show files';
    det.appendChild(sum);
    const table = document.createElement('table');
    table.innerHTML = '<thead><tr><th>File</th><th>Status</th><th>Progress</th><th>Note</th><th></th></tr></thead>';
    const tbody = document.createElement('tbody');
    const order = { active: 0, starting: 1, failed: 2, canceled: 3, duplicate: 4, queued: 5, done: 6 };
    jobs.slice().sort((a, b) => order[a.status] - order[b.status]).forEach(j => {
      const tr = document.createElement('tr');
      const name = j.savedAs ? j.savedAs.split(/[\\/]/).pop() : (j.name || j.url);
      let progress = '';
      if (j.status === 'active' && j._item) {
        const it = j._item;
        progress = formatBytes(it.bytesReceived) + (it.totalBytes > 0 ? ' / ' + formatBytes(it.totalBytes) : '') +
          (j._speed ? '  (' + formatBytes(j._speed) + '/s)' : '') + (it.paused ? '  paused' : '');
      } else if (j.status === 'done') {
        progress = formatBytes(j.bytes || 0);
      }
      let note = j.status === 'done' ? '' : (j.error || '') + (j.attempts ? ' (attempt ' + j.attempts + ')' : '');
      if (j.status === 'duplicate') {
        note = (j.error || 'Already downloaded') + (j.rejectCount > 1 ? ' (rejected ' + j.rejectCount + ' times)' : '');
      }
      [name, STATUS_LABEL[j.status] || j.status, progress, note].forEach((v, i) => {
        const td = document.createElement('td');
        td.textContent = v;
        if (i === 0) { td.className = 'name'; td.title = j.url; }
        if (i === 1) td.className = 'st-' + j.status;
        tr.appendChild(td);
      });
      const act = document.createElement('td');
      if (j.status === 'duplicate' && /^https?:/i.test(j.url || '')) {
        const b = btn('Download anyway', () => send({ type: 'downloadAnyway', jobId: j.id }));
        b.className = 'link';
        b.title = 'Use this if you deleted or moved the file and need it again';
        act.appendChild(b);
      }
      tr.appendChild(act);
      tbody.appendChild(tr);
    });
    table.appendChild(tbody);
    det.appendChild(table);

    box.append(head, path, bar, stats, det);
    casesEl.appendChild(box);
  });

  const all = state.jobs.length;
  const done = state.jobs.filter(j => j.status === 'done').length;
  $('totals').textContent = all ? done + ' of ' + all + ' files done' + (totalSpeed ? '  ·  ' + formatBytes(totalSpeed) + '/s' : '') : '';
}

function btn(text, onClick, cls) {
  const b = document.createElement('button');
  b.textContent = text;
  if (cls) b.className = cls;
  b.onclick = async () => { await onClick(); refresh(); };
  return b;
}

function exportCsv(folder, jobs) {
  const esc = v => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
  const rows = [['File', 'Status', 'Size (bytes)', 'Saved as', 'Error', 'Attempts', 'URL']];
  jobs.forEach(j => rows.push([j.name, j.status, j.bytes || '', j.savedAs || '', j.error || '', j.attempts || 0, j.url]));
  const csv = rows.map(r => r.map(esc).join(',')).join('\r\n');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
  a.download = folder.split('/').pop() + ' - download report.csv';
  a.click();
}

$('saveSettings').onclick = async () => {
  await send({ type: 'setSettings', settings: {
    concurrency: $('concurrency').value, retries: $('retries').value, rootFolder: $('rootFolder').value,
    keepAwake: $('keepAwake').checked, hideBubble: $('hideBubble').checked
  } });
  settingsLoaded = false;
  refresh();
};

$('pauseResume').onclick = async () => {
  await send({ type: state.settings.paused ? 'resume' : 'pause' });
  refresh();
};

refresh();
setInterval(refresh, 1000);
