// Worker restart test: Chrome stops the extension's background worker in the middle of a batch.
// Start tests/fake_portal_server.py first, then: node tests/restart.js
const { chromium } = require('playwright');
const fs = require('fs'), path = require('path'), { spawn } = require('child_process');
const EXT = path.resolve(__dirname, '../extension');
const DL = path.resolve(__dirname, 'out/rsdl'), UD = path.resolve(__dirname, 'out/rsud');
const BASE = 'http://127.0.0.1:8765';
const CASE_DIR = path.join(DL, 'Case Downloads/Restart');
const sleep = ms => new Promise(r => setTimeout(r, ms));
let failures = 0;
const check = (ok, what) => { console.log((ok ? 'PASS ' : 'FAIL ') + what); if (!ok) failures++; };

(async () => {
  fs.rmSync(DL, { recursive: true, force: true }); fs.rmSync(UD, { recursive: true, force: true });
  fs.mkdirSync(DL, { recursive: true }); fs.mkdirSync(UD + '/Default', { recursive: true });
  fs.writeFileSync(UD + '/Default/Preferences', JSON.stringify({ download: { default_directory: DL, prompt_for_download: false } }));
  const proc = spawn(chromium.executablePath(), ['--headless=new', '--no-sandbox', '--remote-debugging-port=9341', '--user-data-dir=' + UD,
    '--disable-extensions-except=' + EXT, '--load-extension=' + EXT, '--no-first-run', '--no-proxy-server', 'about:blank'], { stdio: 'ignore' });
  try {
    await sleep(2500);
    const browser = await chromium.connectOverCDP('http://127.0.0.1:9341');
    const ctx = browser.contexts()[0];
    const cdp = await browser.newBrowserCDPSession();
    await cdp.send('Browser.setDownloadBehavior', { behavior: 'default' });
    await sleep(1500);
    const findWorker = async () => {
      for (const w of ctx.serviceWorkers()) if ((await w.evaluate(() => chrome.runtime.getManifest().name).catch(() => '')) === 'Case Downloader') return w;
      return null;
    };
    let sw = await findWorker();
    const extId = sw.url().split('/')[2];

    const items = Array.from({ length: 40 }, (_, i) => ({ url: BASE + '/medium/Clip_' + String(i).padStart(2, '0') + '.mp4', name: 'Clip_' + String(i).padStart(2, '0') + '.mp4' }));
    await sw.evaluate(m => handlers.addJobs(m), { caseName: 'Restart', items });

    // Stop the worker twice while files are downloading.
    for (const wait of [2500, 4000]) {
      await sleep(wait);
      const { targetInfos } = await cdp.send('Target.getTargets');
      const t = targetInfos.find(x => x.type === 'service_worker' && x.url.includes(extId));
      await cdp.send('Target.closeTarget', { targetId: t.targetId }).catch(() => {});
      console.log('  stopped the worker');
    }

    // The worker comes back on its own (download events, the 30 second watchdog). Open the dashboard to watch.
    const dash = await ctx.newPage();
    await dash.goto(`chrome-extension://${extId}/dashboard.html`);
    let state;
    for (let i = 0; i < 120; i++) {
      await sleep(1000);
      state = await dash.evaluate(() => chrome.runtime.sendMessage({ type: 'getState' }));
      const busy = state.jobs.filter(j => ['queued', 'starting', 'active'].includes(j.status)).length;
      if (i % 10 === 0) console.log('  ' + busy + ' still to go');
      if (!busy) break;
    }
    const jobs = state.jobs.filter(j => j.folder.endsWith('/Restart'));
    const counts = {};
    jobs.forEach(j => { counts[j.status] = (counts[j.status] || 0) + 1; });
    console.log('  statuses:', JSON.stringify(counts));
    const files = fs.readdirSync(CASE_DIR).filter(f => !f.endsWith('.crdownload'));
    const extra = files.filter(f => / \(\d+\)/.test(f));
    console.log('  files on disk:', files.length, extra.length ? '| extra copies: ' + extra.join(', ') : '');
    check(counts.done === 40 && jobs.length === 40, 'all 40 files finish after the worker was stopped twice');
    check(files.length === 40 && !extra.length, 'exactly 40 files on disk: nothing lost, nothing downloaded twice');
    check(files.every(f => fs.statSync(path.join(CASE_DIR, f)).size === 3000000), 'every file is complete (3 MB)');
    await browser.close();
  } finally {
    proc.kill();
  }
  console.log(failures ? failures + ' check(s) FAILED' : 'All checks passed');
  process.exit(failures ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
