// Helpers shared by the background worker, popup and dashboard.

// Make a string safe as a folder or file name on both Windows and Mac.
function safeName(input, fallback = 'Untitled') {
  let s = String(input || '')
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/, '');
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i.test(s)) s = '_' + s;
  if (s.length > 120) s = s.slice(0, 120).trim();
  return s || fallback;
}

function caseFolder(rootFolder, caseName) {
  const root = safeName(rootFolder, 'Case Downloads');
  return root + '/' + safeName(caseName, 'Case ' + new Date().toISOString().slice(0, 10));
}

function normalizeUrl(url) {
  try { return new URL(url).href; } catch (e) { return String(url); }
}

function formatBytes(n) {
  if (!n || n < 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
  return n.toFixed(i === 0 ? 0 : 1) + ' ' + units[i];
}
