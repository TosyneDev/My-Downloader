// Helpers shared by the background worker, popup and dashboard.

// Make a string safe as a folder or file name on both Windows and Mac.
function safeName(input, fallback = 'Untitled', maxLen = 120) {
  let s = String(input || '')
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[. ]+/, '')
    .replace(/[. ]+$/, '');
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i.test(s)) s = '_' + s;
  if (s.length > maxLen) {
    // Shorten but keep the file extension, so long names still open in the right app.
    const m = s.match(/(\.[A-Za-z0-9]{1,6})$/);
    const ext = m ? m[1] : '';
    s = s.slice(0, maxLen - ext.length).trim().replace(/[. ]+$/, '') + ext;
  }
  return s || fallback;
}

// Windows has a 260 character path limit, so folder and file names are kept short.
const MAX_ROOT = 40;
const MAX_CASE = 60;
const MAX_FILE = 100;

function caseFolder(rootFolder, caseName) {
  const root = safeName(rootFolder, 'Case Downloads', MAX_ROOT);
  return root + '/' + safeName(caseName, 'Case ' + new Date().toISOString().slice(0, 10), MAX_CASE);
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
