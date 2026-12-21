// Stress test: months of use. Start tests/fake_portal_server.py first, then: node tests/stress.js
// Seeds 20 old cases (6,000 files) and 3,000 downloads in Chrome's history, then times the parts that grow.
const { chromium } = require('playwright');
const fs = require('fs'), path = require('path'), { spawn } = require('child_process');
const EXT = path.resolve(__dirname, '../extension');
const DL = path.resolve(__dirname, 'out/xdl'), UD = path.resolve(__dirname, 'out/xud');
const BASE = 'http://127.0.0.1:8765';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const HISTORY = Number(process.env.HISTORY || 3000);

(async () => {
  fs.rmSync(DL, { recursive: true, force: true }); fs.rmSync(UD, { recursive: true, force: true });
  fs.mkdirSync(DL, { recursive: true }); fs.mkdirSync(UD + '/Default', { recursive: true });
  fs.writeFileSync(UD + '/Default/Preferences', JSON.stringify({ download: { default_directory: DL, prompt_for_download: false } }));
  const proc = spawn(chromium.executablePath(), ['--headless=new', '--no-sandbox', '--remote-debugging-port=9340', '--user-data-dir=' + UD,
    '--disable-extensions-except=' + EXT, '--load-extension=' + EXT, '--no-first-run', '--no-proxy-server', 'about:blank'], { stdio: 'ignore' });
  const results = {};
  try {
    await sleep(2500);
    const browser = await chromium.connectOverCDP('http://127.0.0.1:9340');
    const ctx = browser.contexts()[0];
    const cdp = await browser.newBrowserCDPSession();
    await cdp.send('Browser.setDownloadBehavior', { behavior: 'default' });
    await sleep(1500);
    let sw;
    for (const w of ctx.serviceWorkers()) if ((await w.evaluate(() => chrome.runtime.getManifest().name)) === 'Case Downloader') sw = w;
    const extId = sw.url().split('/')[2];
    const timed = async (label, fn) => { const t = Date.now(); const r = await fn(); results[label] = (Date.now() - t) + ' ms'; return r; };

    // 1. A long Chrome download history (ordinary downloads, as if browsing for months).
    await timed('seed ' + HISTORY + ' ordinary downloads', () => sw.evaluate(async ({ base, n }) => {
      for (let i = 0; i < n; i += 100) {
        await Promise.all(Array.from({ length: Math.min(100, n - i) }, (_, k) => chrome.downloads.download({ url: base + '/tiny/h' + (i + k) + '.bin' })));
        await new Promise(r => setTimeout(r, 200));
      }
      for (let t = 0; t < 120; t++) {
        const busy = await chrome.downloads.search({ state: 'in_progress' });
        if (!busy.length) break;
        await new Promise(r => setTimeout(r, 500));
      }
    }, { base: BASE, n: HISTORY }));

    // 2. 20 old cases with 300 finished files each.
    await sw.evaluate(async () => {
      const s = await chrome.storage.local.get('jobs');
      const jobs = s.jobs || [];
      for (let c = 0; c < 20; c++) for (let i = 0; i < 300; i++) {
        jobs.push({ id: crypto.randomUUID(), folder: 'Case Downloads/Old case ' + c, url: 'https://portal.example/case' + c + '/file' + i + '.mp4?token=' + 'x'.repeat(120),
          name: 'BWC_' + c + '_' + i + '.mp4', status: 'done', bytes: 250e6, savedAs: '/Users/me/Downloads/Case Downloads/Old case ' + c + '/BWC_' + c + '_' + i + '.mp4', attempts: 0 });
      }
      await chrome.storage.local.set({ jobs });
    });
    await sleep(500);
    results['stored state size'] = Math.round(JSON.stringify(await sw.evaluate(() => chrome.storage.local.get(null))).length / 1024) + ' KB';

    // 3. Everyday operations.
    await sw.evaluate(() => handlers.setLastCase({ caseName: 'warm-up' })); // first read after the seed loads from disk once
    await timed('one state update (e.g. a file finishing)', () => sw.evaluate(() => handlers.setLastCase({ caseName: 'x' })));
    const items = Array.from({ length: 300 }, (_, i) => ({ url: BASE + '/tiny/new' + i + '.mp4', name: 'New_' + i + '.mp4' }));
    await timed('tag 300 scanned files (checkDuplicates)', () => sw.evaluate(m => handlers.checkDuplicates(m), { caseName: 'Big case', items }));
    await sw.evaluate(() => handlers.pause());
    await timed('queue 300 files (addJobs)', () => sw.evaluate(m => handlers.addJobs(m), { caseName: 'Big case', items }));
    await sw.evaluate(() => handlers.resume());
    await timed('download 300 small files end to end', () => sw.evaluate(async () => {
      for (let t = 0; t < 600; t++) {
        const s = await handlers.getState();
        if (!s.jobs.some(j => ['queued', 'starting', 'active'].includes(j.status))) return;
        await new Promise(r => setTimeout(r, 250));
      }
    }));
    const big = await sw.evaluate(async () => (await handlers.getState()).jobs.filter(j => j.folder.endsWith('Big case')).map(j => [j.status, j.error || '', j.attempts]));
    results['big case result'] = big.filter(x => x[0] === 'done').length + ' of 300 done';
    const notDone = big.filter(x => x[0] !== 'done');
    if (notDone.length) console.log('not done:', JSON.stringify(notDone.slice(0, 10)));
    results['a manual download (duplicate check)'] = await sw.evaluate(async base => {
      const t = performance.now();
      const id = await chrome.downloads.download({ url: base + '/tiny/manual.bin' });
      for (let i = 0; i < 200; i++) { const [d] = await chrome.downloads.search({ id }); if (d && d.state === 'complete') break; await new Promise(r => setTimeout(r, 20)); }
      return Math.round(performance.now() - t) + ' ms';
    }, BASE);

    // 4. Dashboard: time for one refresh.
    const dash = await ctx.newPage();
    await dash.goto(`chrome-extension://${extId}/dashboard.html`);
    await sleep(2000);
    results['dashboard refresh (every second)'] = await dash.evaluate(async () => {
      const runs = [];
      for (let i = 0; i < 5; i++) { const t = performance.now(); await refresh(); runs.push(performance.now() - t); }
      return Math.round(runs.reduce((a, b) => a + b) / runs.length) + ' ms average';
    });
    const pop = await ctx.newPage();
    const t0 = Date.now();
    await pop.goto(`chrome-extension://${extId}/popup.html`);
    await pop.waitForFunction(() => document.getElementById('folderHint').textContent.length > 0);
    results['popup opens'] = (Date.now() - t0) + ' ms';
    await browser.close();
  } finally {
    proc.kill();
  }
  console.table(results);
})().catch(e => { console.error(e); process.exit(1); });
