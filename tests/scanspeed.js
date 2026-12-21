// Scan speed on big pages. Start tests/fake_portal_server.py first, then: node tests/scanspeed.js
const { chromium } = require('playwright');
const fs = require('fs'), path = require('path'), { spawn } = require('child_process');
const EXT = path.resolve(__dirname, '../extension');
const UD = path.resolve(__dirname, 'out/ssud');
const sleep = ms => new Promise(r => setTimeout(r, ms));
(async () => {
  fs.rmSync(UD, { recursive: true, force: true }); fs.mkdirSync(UD, { recursive: true });
  const proc = spawn(chromium.executablePath(), ['--headless=new', '--no-sandbox', '--remote-debugging-port=9342', '--user-data-dir=' + UD,
    '--disable-extensions-except=' + EXT, '--load-extension=' + EXT, '--no-first-run', '--no-proxy-server', 'about:blank'], { stdio: 'ignore' });
  try {
    await sleep(2500);
    const browser = await chromium.connectOverCDP('http://127.0.0.1:9342');
    const ctx = browser.contexts()[0];
    await sleep(1500);
    let sw;
    for (const w of ctx.serviceWorkers()) if ((await w.evaluate(() => chrome.runtime.getManifest().name)) === 'Case Downloader') sw = w;
    const extId = sw.url().split('/')[2];
    for (const [page, expect] of [['/long', 1000], ['/lazy', 150]]) {
      const portal = await ctx.newPage();
      await portal.setViewportSize({ width: 1200, height: 800 });
      await portal.goto('http://127.0.0.1:8765' + page);
      await portal.bringToFront();
      const tabId = await sw.evaluate(p => chrome.tabs.query({}).then(t => t.find(x => (x.url || '').endsWith(p)).id), page);
      const pop = await ctx.newPage();
      await pop.goto(`chrome-extension://${extId}/popup.html?tab=${tabId}`);
      await pop.fill('#caseName', 'Speed');
      const t = Date.now();
      await pop.click('#scan');
      await pop.waitForFunction(() => /Scan complete|No downloadable/.test(document.getElementById('status').textContent), null, { timeout: 300000 });
      const n = await pop.$$eval('#list li', l => l.length);
      console.log(page + ': found ' + n + ' of ' + expect + ' in ' + ((Date.now() - t) / 1000).toFixed(1) + ' s');
      await pop.close(); await portal.close();
    }
    await browser.close();
  } finally { proc.kill(); }
})().catch(e => { console.error(e); process.exit(1); });
