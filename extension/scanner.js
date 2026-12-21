// These two functions are injected into the portal page (every frame).
// They must stay self-contained: they cannot use anything outside themselves.

// Finds every downloadable file on the page.
function scanPage() {
  const TYPES = {
    video: ['mp4', 'mov', 'avi', 'wmv', 'mkv', 'm4v', 'mpg', 'mpeg', 'asf', 'ts', 'mts', 'm2ts', '3gp', 'flv',
      'webm', 'avc', 'g64', 'g64x', 'dav', 'h264', '264', 'mxf', 'vob', 'ogv'],
    audio: ['mp3', 'wav', 'm4a', 'aac', 'wma', 'ogg', 'flac', 'amr', 'opus'],
    document: ['pdf', 'doc', 'docx', 'xls', 'xlsx', 'csv', 'txt', 'rtf', 'srt', 'vtt', 'ppt', 'pptx', 'odt', 'xml', 'json', 'html', 'htm', 'msg', 'eml'],
    image: ['jpg', 'jpeg', 'png', 'gif', 'bmp', 'tif', 'tiff', 'heic', 'webp'],
    archive: ['zip', 'rar', '7z', 'tar', 'gz', 'tgz']
  };
  const EXT_TYPE = {};
  for (const [t, list] of Object.entries(TYPES)) list.forEach(e => { EXT_TYPE[e] = t; });

  const host = location.hostname.toLowerCase();
  const items = new Map();
  const notes = [];
  let portal = 'Generic page';

  function extOf(s) {
    const m = String(s || '').toLowerCase().match(/\.([a-z0-9]{1,5})(?:$|[?#])/);
    return m ? m[1] : '';
  }
  function typeOf(name, url) {
    let path = '';
    try { path = new URL(url).pathname; } catch (e) { /* ignore */ }
    return EXT_TYPE[extOf(name)] || EXT_TYPE[extOf(path)] || 'other';
  }
  function clean(s) {
    return String(s || '').replace(/\s+/g, ' ').trim().slice(0, 200);
  }
  function lastSegment(url) {
    try {
      const seg = new URL(url).pathname.split('/').filter(Boolean).pop() || '';
      return decodeURIComponent(seg);
    } catch (e) { return ''; }
  }
  function add(url, name, source) {
    if (!url) return;
    let abs;
    try { abs = new URL(url, location.href); } catch (e) { return; }
    if (!/^https?:$/.test(abs.protocol)) return;
    const href = abs.href;
    if (items.has(href)) return;
    const n = clean(name) || lastSegment(href) || 'file';
    items.set(href, { url: href, name: n, type: typeOf(n, href), source });
  }
  function labelOf(el) {
    return clean(el.getAttribute('download') || el.getAttribute('aria-label') || el.getAttribute('title') || el.innerText || el.textContent);
  }

  // ---------- portal adapters ----------

  if (host.endsWith('dropbox.com')) {
    portal = 'Dropbox';
    const path = location.pathname;
    if (/^\/(scl\/fo|sh)\//.test(path)) {
      const u = new URL(location.href);
      u.searchParams.set('dl', '1');
      add(u.href, clean(document.title.replace(/\s*-\s*Dropbox.*$/i, '')) + ' (whole folder).zip', 'Dropbox folder ZIP');
      notes.push('Dropbox: "whole folder" downloads everything as one ZIP (Dropbox limit: under 250 GB and 10,000 files). Untick it if you want separate files instead.');
    }
    if (/^\/(scl\/fi|s)\//.test(path)) {
      const u = new URL(location.href);
      u.searchParams.set('dl', '1');
      add(u.href, lastSegment(location.href), 'Dropbox file');
    }
    document.querySelectorAll('a[href*="/scl/fi/"], a[href*="dropbox.com/s/"]').forEach(a => {
      try {
        const u = new URL(a.href);
        u.searchParams.set('dl', '1');
        add(u.href, labelOf(a) || lastSegment(u.href), 'Dropbox file');
      } catch (e) { /* ignore */ }
    });
  } else if (host === 'drive.google.com') {
    portal = 'Google Drive';
    const fileMatch = location.pathname.match(/\/file\/d\/([\w-]{20,})/);
    if (fileMatch) {
      add('https://drive.usercontent.google.com/download?id=' + fileMatch[1] + '&export=download&confirm=t',
        document.title.replace(/\s*-\s*Google Drive$/i, ''), 'Google Drive file');
    }
    document.querySelectorAll('[data-id]').forEach(el => {
      const id = el.getAttribute('data-id');
      if (!/^[\w-]{25,}$/.test(id || '')) return;
      const label = clean(el.getAttribute('aria-label') || (el.innerText || '').split('\n')[0]);
      if (/folder/i.test(label) || /folder/i.test(el.getAttribute('data-tooltip') || '')) return;
      const name = (label.split(/\s+(?:Shared|Video|PDF|Image|Audio|Compressed|Text|Microsoft|Google|Unknown|More info)\b/)[0] || label);
      add('https://drive.usercontent.google.com/download?id=' + id + '&export=download&confirm=t', name, 'Google Drive file');
    });
    notes.push('Google Drive: scroll to the very bottom of the folder before scanning so every file is loaded. Subfolders are skipped: open each one and scan it too.');
  } else if (host.endsWith('box.com')) {
    portal = 'Box';
    document.querySelectorAll('a[href*="/file/"]').forEach(a => {
      const m = a.href.match(/\/s\/([\w-]+)\/file\/(\d+)/);
      if (m) {
        add('https://app.box.com/index.php?rm=box_download_shared_file&shared_name=' + m[1] + '&file_id=f_' + m[2],
          labelOf(a), 'Box file');
      }
    });
    const single = location.pathname.match(/\/s\/([\w-]+)$/);
    if (single && !items.size) {
      notes.push('Box: if this is a single file, use the Box "Download" button with Capture mode on.');
    }
  } else if (host.endsWith('sharepoint.com') || host.includes('onedrive') || host === '1drv.ms') {
    portal = 'OneDrive / SharePoint';
    notes.push('OneDrive/SharePoint: if few files are found, turn on Capture mode, select all files, and press the site\'s own "Download" button (it makes one ZIP).');
  } else if (host.endsWith('evidence.com')) {
    portal = 'Axon Evidence.com';
    notes.push('Axon: if no files are listed, use "Click all Download buttons" below, or use Axon\'s own "Download all" button with Capture mode on. Everything lands in the case folder.');
  } else if (host.includes('nextrequest')) {
    portal = 'NextRequest';
    notes.push('NextRequest: documents are split into pages. Scan, add to the queue, go to the next page, scan again. Files already queued are skipped.');
  } else if (host.includes('govqa') || host.includes('mycusthelp')) {
    portal = 'GovQA';
    notes.push('GovQA: open the request\'s attachments/response section before scanning.');
  } else if (host.includes('justfoia')) {
    portal = 'JustFOIA';
  } else if (host.includes('genetec') || host.includes('clearance')) {
    portal = 'Genetec Clearance';
    notes.push('Genetec Clearance: if no files are listed, use "Click all Download buttons" or the portal\'s download button with Capture mode on.');
  } else if (host.includes('veritone')) {
    portal = 'Veritone';
    notes.push('Veritone: if no files are listed, use "Click all Download buttons" with Capture mode on.');
  } else if (host.includes('wetransfer') || host.includes('we.tl')) {
    portal = 'WeTransfer';
    notes.push('WeTransfer: turn on Capture mode and press "Download all".');
  }

  // ---------- generic scan (runs on every portal) ----------

  const KEYWORDS = /(\/download|download\.aspx|[?&]download=|export=download|[?&]dl=1|attachment|getfile|getdocument|filedownload|\/files?\/\d+\/(content|download))/i;
  document.querySelectorAll('a[href]').forEach(a => {
    const href = a.href;
    if (!href || /^(javascript|mailto|tel|blob|data):/i.test(href)) return;
    let path = '';
    try { path = new URL(href).pathname; } catch (e) { return; }
    const isFile = !!EXT_TYPE[extOf(path)];
    if (a.hasAttribute('download') || isFile || KEYWORDS.test(href)) {
      const label = labelOf(a);
      const useLabel = label && label.length < 150 && !/^download$/i.test(label);
      add(href, a.getAttribute('download') || (isFile ? lastSegment(href) : (useLabel ? label : lastSegment(href))), 'Link');
    }
  });
  document.querySelectorAll('video[src], audio[src], video source[src], audio source[src]').forEach(el => {
    add(el.src, lastSegment(el.src), 'Media player');
  });

  const blobs = document.querySelectorAll('a[href^="blob:"]').length;
  if (blobs) notes.push(blobs + ' link(s) on this page are temporary (blob) links that only the page can download. Use Capture mode and click them.');

  const downloadButtons = Array.from(document.querySelectorAll('button, [role="button"], a, [role="menuitem"]'))
    .filter(el => /\bdownload\b/i.test(labelOf(el))).length;

  return {
    portal,
    title: document.title,
    url: location.href,
    isTop: window === window.top,
    items: Array.from(items.values()),
    notes,
    downloadButtons
  };
}

// Clicks the page's own "Download" buttons one after another.
// mode: 'count' only counts them, 'click' clicks them.
async function clickDownloadButtons(mode, delayMs) {
  function label(el) {
    return String(el.getAttribute('aria-label') || el.getAttribute('title') || el.innerText || el.textContent || '')
      .replace(/\s+/g, ' ').trim();
  }
  function visible(el) {
    const r = el.getBoundingClientRect();
    const st = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none' && !el.disabled;
  }
  const all = Array.from(document.querySelectorAll('button, [role="button"], a, [role="menuitem"]'))
    .filter(el => visible(el))
    .filter(el => {
      const t = label(el);
      return t.length < 80 && /\bdownload\b/i.test(t);
    });
  // Drop elements nested inside another match so one button is not clicked twice.
  const matches = all.filter(el => !all.some(o => o !== el && o.contains(el)));
  const bulk = matches.filter(el => /download\s+(all|selected|zip|everything)|all\s+files/i.test(label(el)));
  const perFile = matches.filter(el => !bulk.includes(el) && !/app|extension|install|log|report|history/i.test(label(el)));

  if (mode === 'count') {
    return { perFile: perFile.length, bulk: bulk.map(label).slice(0, 5) };
  }
  let clicked = 0;
  for (const el of perFile) {
    el.scrollIntoView({ block: 'center' });
    el.click();
    clicked++;
    await new Promise(r => setTimeout(r, delayMs));
  }
  return { clicked };
}

// Scrolls every scrollable area of the page down by about one screen.
// Portals that load files as you scroll (or only keep visible rows on the page)
// are scanned between steps, so nothing is missed.
// reset=true scrolls everything back to the top first.
async function scrollStep(reset, factor) {
  const areas = [document.scrollingElement || document.documentElement].concat(
    Array.from(document.querySelectorAll('body *')).filter(el =>
      el.scrollHeight > el.clientHeight + 40 && el.clientHeight > 100 &&
      /(auto|scroll|overlay)/.test(getComputedStyle(el).overflowY))
  );
  let moved = false;
  for (const el of areas) {
    if (reset) { el.scrollTop = 0; continue; }
    const before = el.scrollTop;
    // factor grows while no new files appear, so ordinary long pages are crossed quickly.
    el.scrollTop = before + Math.max(150, el.clientHeight * 0.75 * (factor || 1));
    if (el.scrollTop > before + 1) {
      moved = true;
      // Tell the page right away, so lists that redraw on scroll update before we scan.
      const target = (el === document.scrollingElement || el === document.documentElement) ? window : el;
      target.dispatchEvent(new Event('scroll'));
    }
  }
  // Short pause while moving; a longer one at the bottom, where portals load the next batch.
  await new Promise(r => setTimeout(r, reset ? 300 : moved ? 250 : 1200));
  return moved;
}
