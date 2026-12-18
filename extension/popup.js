const $ = id => document.getElementById(id);
const send = msg => chrome.runtime.sendMessage(msg);

let found = [];
let activeType = 'all';
let rootFolder = 'Case Downloads';

async function getTabId() {
  // ?tab=<id> lets the automated tests point the popup at a tab.
  const fromUrl = new URLSearchParams(location.search).get('tab');
  if (fromUrl) return Number(fromUrl);
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab && tab.id;
}

function setStatus(text, isError) {
  $('status').textContent = text;
  $('status').className = 'status' + (isError ? ' error' : '');
}

function caseName() {
  return $('caseName').value.trim();
}

function updateFolderHint() {
  const name = caseName();
  $('folderHint').textContent = name
    ? 'Saves to: Downloads/' + caseFolder(rootFolder, name)
    : 'Type a case name first. Each case gets its own folder.';
}

function requireCase() {
  if (caseName()) return true;
  setStatus('Type a case name first.', true);
  $('caseName').focus();
  return false;
}

async function init() {
  const state = await send({ type: 'getState' });
  rootFolder = state.settings.rootFolder;
  $('caseName').value = state.capture.active ? state.capture.caseName : (state.lastCase || '');
  $('capture').checked = state.capture.active;
  updateFolderHint();
}

$('caseName').addEventListener('input', () => {
  updateFolderHint();
  send({ type: 'setLastCase', caseName: caseName() });
  if ($('capture').checked && caseName()) send({ type: 'setCapture', active: true, caseName: caseName() });
});

$('openDashboard').addEventListener('click', () => {
  chrome.tabs.create({ url: chrome.runtime.getURL('dashboard.html') });
});

$('capture').addEventListener('change', async () => {
  if ($('capture').checked && !requireCase()) { $('capture').checked = false; return; }
  const cap = await send({ type: 'setCapture', active: $('capture').checked, caseName: caseName() });
  setStatus(cap.active ? 'Capture mode is ON. Downloads go to Downloads/' + cap.folder : 'Capture mode is off.');
});

async function scanFrames(tabId) {
  // Some frames (browser pages, PDF viewers) cannot be scanned: skip those, keep the rest.
  const results = await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, func: scanPage });
  return results.map(r => r.result).filter(Boolean);
}

$('scan').addEventListener('click', async () => {
  const tabId = await getTabId();
  const byUrl = new Map();
  const notes = new Set();
  let portal = 'Generic page';
  let buttons = 0;

  function merge(list) {
    buttons = 0;
    for (const res of list) {
      if (res.portal !== 'Generic page' && (res.isTop || portal === 'Generic page')) portal = res.portal;
      res.notes.forEach(n => notes.add(n));
      buttons += res.downloadButtons;
      res.items.forEach(it => { if (!byUrl.has(it.url)) byUrl.set(it.url, { ...it, checked: true }); });
    }
  }

  $('scan').disabled = true;
  try {
    setStatus('Scanning...');
    merge(await scanFrames(tabId));
    if ($('deepScan').checked) {
      await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, func: scrollStep, args: [true] });
      merge(await scanFrames(tabId));
      // Keep scrolling until nothing moves 3 times in a row (the page stopped loading more).
      let still = 0;
      for (let round = 0; round < 400 && still < 3; round++) {
        const moved = await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, func: scrollStep, args: [false] });
        merge(await scanFrames(tabId));
        still = moved.some(r => r.result) ? 0 : still + 1;
        setStatus('Scrolling through the page... ' + byUrl.size + ' files found so far. Keep this popup open.');
      }
      await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, func: scrollStep, args: [true] });
    }
  } catch (e) {
    setStatus('Cannot scan this page: ' + e.message, true);
    $('scan').disabled = false;
    return;
  }
  $('scan').disabled = false;

  found = Array.from(byUrl.values());
  if (!found.length && buttons) {
    notes.add('No direct file links found, but this page has ' + buttons + ' "Download" button(s). Try "Click all Download buttons".');
  }
  $('portal').textContent = portal;
  $('notes').innerHTML = '';
  notes.forEach(n => {
    const p = document.createElement('p');
    p.className = 'note';
    p.textContent = n;
    $('notes').appendChild(p);
  });
  activeType = 'all';
  $('results').hidden = false;
  render();
  setStatus(found.length ? 'Scan complete.' : 'No downloadable files found on this page.');
});

function render() {
  const counts = { all: found.length };
  found.forEach(f => { counts[f.type] = (counts[f.type] || 0) + 1; });
  $('filters').innerHTML = '';
  Object.keys(counts).forEach(t => {
    const b = document.createElement('button');
    b.className = 'chip' + (t === activeType ? ' on' : '');
    b.textContent = t + ' (' + counts[t] + ')';
    b.onclick = () => {
      activeType = t;
      found.forEach(f => { f.checked = t === 'all' || f.type === t; });
      render();
    };
    $('filters').appendChild(b);
  });

  const list = $('list');
  list.innerHTML = '';
  found.forEach(f => {
    if (activeType !== 'all' && f.type !== activeType) return;
    const li = document.createElement('li');
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = f.checked;
    cb.onchange = () => { f.checked = cb.checked; updateCount(); };
    const span = document.createElement('span');
    span.textContent = f.name;
    span.title = f.url;
    const tag = document.createElement('em');
    tag.textContent = f.type;
    li.append(cb, span, tag);
    list.appendChild(li);
  });
  updateCount();
}

function updateCount() {
  const n = found.filter(f => f.checked).length;
  $('count').textContent = found.length + ' found';
  $('download').textContent = 'Download ' + n + ' file' + (n === 1 ? '' : 's');
  $('download').disabled = n === 0;
}

$('selectAll').onclick = () => { found.forEach(f => { f.checked = activeType === 'all' || f.type === activeType; }); render(); };
$('selectNone').onclick = () => { found.forEach(f => { f.checked = false; }); render(); };

$('download').addEventListener('click', async () => {
  if (!requireCase()) return;
  const items = found.filter(f => f.checked).map(f => ({ url: f.url, name: f.name, type: f.type }));
  const r = await send({ type: 'addJobs', caseName: caseName(), items });
  if (r.error) { setStatus(r.error, true); return; }
  let msg = 'Queued ' + r.added + ' file(s)';
  if (r.skipped) msg += ', skipped ' + r.skipped + ' already downloaded or queued';
  if (r.replaced) msg += ', replaced ' + r.replaced + ' failed link(s) with fresh ones';
  msg += '. Saving to Downloads/' + r.folder + '. You can close this popup.';
  if (r.paused) msg += ' Downloads are PAUSED: press "Resume all" in the dashboard.';
  setStatus(msg, r.paused);
});

$('clickAll').addEventListener('click', async () => {
  if (!requireCase()) return;
  const tabId = await getTabId();
  let results;
  try {
    results = await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, func: clickDownloadButtons, args: ['count', 0] });
  } catch (e) {
    setStatus('Cannot use this page: ' + e.message, true);
    return;
  }
  const perFile = results.reduce((n, r) => n + ((r.result && r.result.perFile) || 0), 0);
  const bulk = results.flatMap(r => (r.result && r.result.bulk) || []);
  if (!perFile) {
    setStatus(bulk.length
      ? 'No single-file buttons, but found "' + bulk[0] + '". Turn on Capture mode and press that button yourself.'
      : 'No "Download" buttons found on this page.', true);
    return;
  }
  let msg = 'Found ' + perFile + ' "Download" button(s). Click them all, one every 1.5 seconds?\n\n' +
    'Capture mode will be switched on so every file goes into the case folder.\n' +
    'If Chrome asks "Download multiple files?", choose Allow.\n' +
    'If some files are missing afterwards, allow pop-ups for this site (icon at the right of the address bar) and run it again.';
  if (bulk.length) msg += '\n\nTip: this page also has "' + bulk[0] + '". Using that may be faster.';
  if (!confirm(msg)) return;
  await send({ type: 'setCapture', active: true, caseName: caseName() });
  $('capture').checked = true;
  setStatus('Clicking ' + perFile + ' buttons. Keep the portal tab open. Watch progress in the dashboard.');
  chrome.scripting.executeScript({ target: { tabId, allFrames: true }, func: clickDownloadButtons, args: ['click', 1500] });
});

init();
