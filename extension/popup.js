const $ = id => document.getElementById(id);
const send = msg => chrome.runtime.sendMessage(msg);

let found = [];
let activeType = 'all';
let rootFolder = 'Case Downloads';

// Pages the browser does not let any extension read.
function isBrowserPage(url) {
  return /^(chrome|edge|brave|about|chrome-extension|devtools|view-source):/i.test(url || '') ||
    /^https:\/\/(chrome\.google\.com\/webstore|chromewebstore\.google\.com|microsoftedge\.microsoft\.com\/addons)/i.test(url || '');
}

function friendlyPageError(e) {
  const m = String(e && e.message || e);
  if (/chrome:\/\/|edge:\/\/|extensions gallery|cannot be scripted|Cannot access contents of url "(about|chrome)/i.test(m)) {
    return 'This tab is a browser page, not a website. Open the police portal page in this tab first, then click Case Downloader again. ' +
      'If you have a link from an email, paste it in "Got links in an email?" below.';
  }
  if (/Cannot access contents|permission/i.test(m)) {
    return 'The browser is not letting the extension read this page. Reload the page and try again.';
  }
  return m;
}

// Explains what happened after adding files, including any rejected as already downloaded.
function addResultMessage(r, word) {
  let msg = 'Queued ' + r.added + ' ' + word + '(s)';
  if (r.inQueue) msg += ', ' + r.inQueue + ' already in the queue';
  if (r.replaced) msg += ', replaced ' + r.replaced + ' failed link(s) with fresh ones';
  msg += '. Saving to Downloads/' + r.folder + '.';
  if (r.rejected && r.rejected.length) {
    msg += ' REJECTED ' + r.rejected.length + ' (Already downloaded): ' +
      r.rejected.slice(0, 3).map(x => x.name).join(', ') + (r.rejected.length > 3 ? ' and ' + (r.rejected.length - 3) + ' more' : '') + '.';
  }
  if (r.paused) msg += ' Downloads are PAUSED: press "Resume all" in the dashboard.';
  return msg;
}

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

function showPower(on) {
  $('power').checked = on;
  $('powerText').textContent = on ? 'On' : 'Off';
  $('offCard').hidden = on;
  $('mainUi').hidden = !on;
  if (!on) setStatus('');
}

$('power').addEventListener('change', async () => {
  const st = await send({ type: 'setEnabled', enabled: $('power').checked });
  showPower(st.settings.enabled);
  if (st.settings.enabled) setStatus('Switched on.');
});
$('switchOn').addEventListener('click', async () => {
  const st = await send({ type: 'setEnabled', enabled: true });
  showPower(st.settings.enabled);
  setStatus('Switched on.');
});

async function init() {
  const state = await send({ type: 'getState' });
  showPower(state.settings.enabled);
  if (!state.settings.enabled) return;
  try {
    const tab = await chrome.tabs.get(await getTabId());
    if (isBrowserPage(tab.url)) {
      setStatus('This tab is a browser page. To scan, open the police portal page first. ' +
        'Or paste a link from an email in "Got links in an email?" below.', true);
    }
  } catch (e) { /* ignore */ }
  rootFolder = state.settings.rootFolder;
  $('caseName').value = state.capture.active ? state.capture.caseName : (state.lastCase || '');
  $('capture').checked = state.capture.active;
  updateFolderHint();
}

function extractUrls(text) {
  const out = [];
  for (let u of String(text || '').match(/https?:\/\/[^\s<>"'\]\[]+/gi) || []) {
    u = u.replace(/[).,;:!?]+$/, '');
    try { u = new URL(u).href; } catch (e) { continue; }
    if (!out.includes(u)) out.push(u);
  }
  return out;
}

$('caseName').addEventListener('input', () => {
  if (/https?:\/\//i.test(caseName())) {
    // A link was pasted where the case name goes: move it to the links box.
    const urls = extractUrls(caseName());
    $('links').value = ($('links').value ? $('links').value + '\n' : '') + urls.join('\n');
    $('pasteBox').open = true;
    $('caseName').value = '';
    updateFolderHint();
    setStatus('That was a link, not a case name, so I moved it to the links box. Type a short case name ' +
      '(for example "Kenosha County 2026-12"), then press "Download these links".', true);
    $('caseName').focus();
    return;
  }
  updateFolderHint();
  send({ type: 'setLastCase', caseName: caseName() });
  if (found.length) {
    clearTimeout(window._dupTimer);
    window._dupTimer = setTimeout(async () => {
      found.forEach(f => { f.checked = true; });
      await tagDuplicates();
      render();
    }, 400);
  }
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
      let factor = 1;
      for (let round = 0; round < 400 && still < 3; round++) {
        const before = byUrl.size;
        const moved = await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, func: scrollStep, args: [false, factor] });
        merge(await scanFrames(tabId));
        // New files appeared: go carefully. Nothing new: take bigger leaps.
        factor = byUrl.size > before ? 1 : Math.min(factor * 2, 16);
        still = moved.some(r => r.result) ? 0 : still + 1;
        setStatus('Scrolling through the page... ' + byUrl.size + ' files found so far. Keep this popup open.');
      }
      await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, func: scrollStep, args: [true] });
    }
  } catch (e) {
    setStatus(friendlyPageError(e), true);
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
  await tagDuplicates();
  render();
  const dupes = found.filter(f => f.dup && f.dup.kind === 'downloaded').length;
  setStatus(!found.length ? 'No downloadable files found on this page.'
    : 'Scan complete.' + (dupes ? ' ' + dupes + ' file(s) are already downloaded and were unticked.' : ''));
});

// Marks files that are already downloaded (or already queued) for this case, and unticks them.
async function tagDuplicates() {
  found.forEach(f => { f.dup = null; });
  if (!caseName() || !found.length) return;
  const map = await send({ type: 'checkDuplicates', caseName: caseName(), items: found.map(f => ({ url: f.url, name: f.name })) });
  if (!map || map.error) return;
  found.forEach(f => {
    f.dup = map[f.url] || null;
    if (f.dup) f.checked = false;
  });
}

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
      found.forEach(f => { f.checked = !f.dup && (t === 'all' || f.type === t); });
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
    if (f.dup) {
      const flag = document.createElement('b');
      flag.className = 'dup';
      flag.textContent = f.dup.kind === 'queued' ? 'In queue' : 'Already downloaded';
      flag.title = f.dup.reason;
      li.classList.add('is-dup');
      li.append(cb, span, flag, tag);
    } else {
      li.append(cb, span, tag);
    }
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

$('selectAll').onclick = () => { found.forEach(f => { f.checked = !f.dup && (activeType === 'all' || f.type === activeType); }); render(); };
$('selectNone').onclick = () => { found.forEach(f => { f.checked = false; }); render(); };

$('download').addEventListener('click', async () => {
  if (!requireCase()) return;
  const picked = found.filter(f => f.checked);
  const again = picked.filter(f => f.dup && f.dup.kind === 'downloaded');
  let force = false;
  if (again.length) {
    force = confirm(again.length + ' of the ticked files are ALREADY DOWNLOADED:\n\n' +
      again.slice(0, 5).map(f => '  ' + f.name).join('\n') + (again.length > 5 ? '\n  and ' + (again.length - 5) + ' more' : '') +
      '\n\nOK = download them again anyway (as extra copies)\nCancel = skip them (recommended)');
  }
  const items = picked.map(f => ({ url: f.url, name: f.name, type: f.type }));
  const r = await send({ type: 'addJobs', caseName: caseName(), items, force });
  if (r.error) { setStatus(r.error, true); return; }
  setStatus(addResultMessage(r, 'file'), r.paused || (!r.added && r.rejected.length));
  await tagDuplicates();
  render();
});

$('clickAll').addEventListener('click', async () => {
  if (!requireCase()) return;
  const tabId = await getTabId();
  let results;
  try {
    results = await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, func: clickDownloadButtons, args: ['count', 0] });
  } catch (e) {
    setStatus(friendlyPageError(e), true);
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

// Turns a pasted link into the address that downloads the file, where possible.
function linkToItem(url) {
  let u;
  try { u = new URL(url); } catch (e) { return null; }
  const host = u.hostname.toLowerCase();
  const seg = decodeURIComponent(u.pathname.split('/').filter(Boolean).pop() || '');
  if (host.endsWith('dropbox.com')) {
    u.searchParams.set('dl', '1');
    return { url: u.href, name: /^(scl|fo|fi|sh|s)$/.test(seg) ? '' : seg, kind: 'file' };
  }
  if (host === 'drive.google.com') {
    const m = u.pathname.match(/\/file\/d\/([\w-]{20,})/) || [null, u.searchParams.get('id')];
    if (m[1] && !/\/folders\//.test(u.pathname)) {
      return { url: 'https://drive.usercontent.google.com/download?id=' + m[1] + '&export=download&confirm=t', name: '', kind: 'file' };
    }
    return { url: u.href, kind: 'page' }; // a folder: needs to be opened and scanned
  }
  if (host.endsWith('box.com') || host.endsWith('sharepoint.com') || host.includes('onedrive') || host === '1drv.ms' ||
      host.includes('nextrequest') || host.includes('govqa') || host.includes('mycusthelp') || host.includes('justfoia') ||
      host.includes('wetransfer') || host === 'we.tl') {
    return { url: u.href, kind: 'page' };
  }
  if (host.endsWith('evidence.com') && !/download/i.test(u.pathname)) {
    return { url: u.href, kind: 'page' }; // an Axon share page, not a direct download
  }
  return { url: u.href, name: /\.[a-z0-9]{2,5}$/i.test(seg) ? seg : '', kind: 'file' };
}

$('downloadLinks').addEventListener('click', async () => {
  const urls = extractUrls($('links').value);
  if (!urls.length) { setStatus('No links found. Paste the link (starting with https://) into the box.', true); return; }
  if (!requireCase()) return;
  const parsed = urls.map(linkToItem).filter(Boolean);
  const files = parsed.filter(p => p.kind === 'file');
  const pages = parsed.filter(p => p.kind === 'page');
  let msg = '';
  if (files.length) {
    const r = await send({ type: 'addJobs', caseName: caseName(),
      items: files.map(f => ({ url: f.url, name: f.name, type: 'other', source: 'paste' })) });
    if (r.error) { setStatus(r.error, true); return; }
    msg += addResultMessage(r, 'link');
  }
  if (pages.length) {
    msg += (msg ? ' ' : '') + pages.length + ' link(s) open a portal page (not a file): press "Open them in tabs", then on each page click Case Downloader and "Scan this page".';
  }
  setStatus(msg, !files.length);
});

$('openLinks').addEventListener('click', async () => {
  const urls = extractUrls($('links').value);
  if (!urls.length) { setStatus('No links found. Paste the link (starting with https://) into the box.', true); return; }
  if (caseName()) await send({ type: 'setLastCase', caseName: caseName() });
  for (const u of urls) await chrome.tabs.create({ url: u, active: false });
  setStatus('Opened ' + urls.length + ' tab(s). Go to each one, sign in if asked, then click Case Downloader and press "Scan this page".');
});

init();
