// Reliability test. Start tests/fake_portal_server.py first, then: node tests/reliability.js
// Checks: scroll-loaded lists, expired links, forbidden links, stuck downloads,
// replacing failed links on rescan, and skipping files already on disk.
const { chromium } = require('playwright');
const fs = require('fs'), path = require('path'), { spawn } = require('child_process');
const EXT = path.resolve(__dirname, '../extension');
const DL = path.resolve(__dirname, 'out/rdl'), UD = path.resolve(__dirname, 'out/rud');
const sleep = ms => new Promise(r => setTimeout(r, ms));
let failures = 0;
const check = (ok, what) => { console.log((ok ? 'PASS ' : 'FAIL ') + what); if (!ok) failures++; };

(async () => {
  fs.rmSync(DL, { recursive: true, force: true }); fs.rmSync(UD, { recursive: true, force: true });
  fs.mkdirSync(DL, { recursive: true }); fs.mkdirSync(UD + '/Default', { recursive: true });
  fs.writeFileSync(UD + '/Default/Preferences', JSON.stringify({ download: { default_directory: DL, prompt_for_download: false } }));
  const proc = spawn(chromium.executablePath(), ['--headless=new', '--no-sandbox', '--remote-debugging-port=9334', '--user-data-dir=' + UD,
    '--disable-extensions-except=' + EXT, '--load-extension=' + EXT, '--no-first-run', '--no-proxy-server', 'about:blank'], { stdio: 'ignore' });
  try {
    await sleep(2500);
    const browser = await chromium.connectOverCDP('http://127.0.0.1:9334');
    const ctx = browser.contexts()[0];
    const cdp = await browser.newBrowserCDPSession();
    await cdp.send('Browser.setDownloadBehavior', { behavior: 'default' });
    await sleep(1500);
    let sw;
    for (const w of ctx.serviceWorkers()) if ((await w.evaluate(() => chrome.runtime.getManifest().name)) === 'Case Downloader') sw = w;
    const extId = sw.url().split('/')[2];
    const jobs = () => sw.evaluate(async () => (await chrome.storage.local.get('jobs')).jobs || []);
    const send = msg => sw.evaluate(m => handlers[m.type](m), msg);

    // 1. Scroll-loaded list: only 12 of 150 rows exist on the page at any time.
    const portal = await ctx.newPage();
    await portal.goto('http://127.0.0.1:8765/lazy');
    const tabId = await sw.evaluate(async () => (await chrome.tabs.query({})).find(t => (t.url || '').includes('/lazy')).id);
    const pop = await ctx.newPage();
    await pop.goto(`chrome-extension://${extId}/popup.html?tab=${tabId}`);
    await portal.bringToFront();
    await pop.fill('#caseName', 'Lazy');
    await pop.click('#deepScan'); // off
    await pop.click('#scan'); await pop.waitForFunction(() => !document.getElementById('scan').disabled);
    const quick = await pop.$$eval('#list li', l => l.length);
    await pop.click('#deepScan'); // on
    await pop.click('#scan'); await pop.waitForFunction(() => !document.getElementById('scan').disabled, null, { timeout: 120000 });
    const deep = await pop.$$eval('#list li', l => l.length);
    console.log('  quick scan found', quick, '| scroll scan found', deep);
    check(quick < 150 && deep === 150, 'scroll scan finds all 150 files in a list that only shows 12 at a time');

    // 2. Expired link, forbidden link, stuck download.
    await sw.evaluate(async () => { const s = await chrome.storage.local.get('settings'); await chrome.storage.local.set({ settings: { ...s.settings, stallMs: 4000 } }); });
    const base = 'http://127.0.0.1:8765';
    await send({ type: 'addJobs', caseName: 'Traps', items: [
      { url: base + '/expired/Video_A.mp4', name: 'Video_A.mp4' },
      { url: base + '/forbidden/Video_B.mp4', name: 'Video_B.mp4' },
      { url: base + '/stall/Video_C.mp4', name: 'Video_C.mp4' },
      { url: base + '/files/Video_D.mp4', name: 'Video_D.mp4' }
    ] });
    for (let i = 0; i < 40; i++) {
      await sleep(2000);
      await sw.evaluate(() => reconcile());
      const j = (await jobs()).filter(x => x.folder.endsWith('/Traps'));
      if (j.every(x => ['done', 'failed'].includes(x.status))) break;
    }
    const t = Object.fromEntries((await jobs()).filter(x => x.folder.endsWith('/Traps')).map(x => [x.name, x]));
    for (const [n, x] of Object.entries(t)) console.log('  ', n, x.status, 'attempts=' + (x.attempts || 0), x.error || '');
    check(t['Video_A.mp4'].status === 'failed' && /web page instead/.test(t['Video_A.mp4'].error) && t['Video_A.mp4'].attempts === 1,
      'expired link: detected login page, no pointless retries');
    check(!fs.existsSync(path.join(DL, 'Case Downloads/Traps/Video_A.mp4')) &&
      !fs.readdirSync(path.join(DL, 'Case Downloads/Traps')).some(f => /Video_A|download|\.html?$/i.test(f)),
      'expired link: the login page was not left in the case folder');
    check(t['Video_B.mp4'].status === 'failed' && t['Video_B.mp4'].attempts === 1 && /expired/.test(t['Video_B.mp4'].error),
      'forbidden link: failed once with a clear message, no pointless retries');
    check(t['Video_C.mp4'].status === 'done' && t['Video_C.mp4'].bytes === 3000000, 'stuck download: detected and restarted, full file saved');
    check(t['Video_D.mp4'].status === 'done', 'normal file still downloads alongside the traps');

    // 3. Rescan gives a fresh link with the same file name: replaces the failed one.
    const r1 = await send({ type: 'addJobs', caseName: 'Traps', items: [{ url: base + '/fresh/Video_A.mp4?token=new', name: 'Video_A.mp4' }] });
    check(r1.added === 1 && r1.replaced === 1, 'rescan with a fresh link replaces the failed file');
    // Same name as a done file but new link (portal tokens change every visit): skipped.
    const r2 = await send({ type: 'addJobs', caseName: 'Traps', items: [{ url: base + '/files/Video_D.mp4?token=other', name: 'Video_D.mp4' }] });
    check(r2.skipped === 1 && r2.added === 0, 'same file with a new link is not downloaded twice');
    await sleep(4000);

    // 4. Remove the case from the list, add again: files already on disk are skipped.
    await send({ type: 'clearCase', folder: 'Case Downloads/Traps' });
    const r3 = await send({ type: 'addJobs', caseName: 'Traps', items: [{ url: base + '/files/Video_D.mp4', name: 'Video_D.mp4' }] });
    check(r3.skipped === 1, 'file already on disk is skipped even after clearing the list');

    // 5. Long names are shortened but keep the extension.
    const longName = 'Officer_' + 'X'.repeat(180) + '.mp4';
    await send({ type: 'addJobs', caseName: 'Long ' + 'Y'.repeat(150), items: [{ url: base + '/files/' + longName, name: longName }] });
    await sleep(4000);
    const lj = (await jobs()).find(x => x.name === longName);
    const saved = lj && lj.savedAs ? path.relative(DL, lj.savedAs) : '';
    console.log('  saved as:', saved, '(' + saved.length + ' chars)');
    check(lj && lj.status === 'done' && saved.length < 220 && saved.endsWith('.mp4'), 'very long names are shortened and keep .mp4');

    console.log(require('child_process').execSync('find "' + DL + '" -type f | sed "s#' + DL + '/##" | grep -v Lazy | sort').toString());
    await browser.close();
  } finally {
    proc.kill();
  }
  console.log(failures ? failures + ' check(s) FAILED' : 'All checks passed');
  process.exit(failures ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
