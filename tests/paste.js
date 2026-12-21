// Paste-links test. Start tests/fake_portal_server.py first, then: node tests/paste.js
const { chromium } = require('playwright');
const fs = require('fs'), path = require('path'), { spawn } = require('child_process');
const EXT = path.resolve(__dirname, '../extension');
const DL = path.resolve(__dirname, 'out/pdl'), UD = path.resolve(__dirname, 'out/pud');
const sleep = ms => new Promise(r => setTimeout(r, ms));
let failures = 0;
const check = (ok, what) => { console.log((ok ? 'PASS ' : 'FAIL ') + what); if (!ok) failures++; };

(async () => {
  fs.rmSync(DL, { recursive: true, force: true }); fs.rmSync(UD, { recursive: true, force: true });
  fs.mkdirSync(DL, { recursive: true }); fs.mkdirSync(UD + '/Default', { recursive: true });
  fs.writeFileSync(UD + '/Default/Preferences', JSON.stringify({ download: { default_directory: DL, prompt_for_download: false } }));
  const proc = spawn(chromium.executablePath(), ['--headless=new', '--no-sandbox', '--remote-debugging-port=9335', '--user-data-dir=' + UD,
    '--disable-extensions-except=' + EXT, '--load-extension=' + EXT, '--no-first-run', '--no-proxy-server', 'chrome://newtab'], { stdio: 'ignore' });
  try {
    await sleep(2500);
    const browser = await chromium.connectOverCDP('http://127.0.0.1:9335');
    const ctx = browser.contexts()[0];
    const cdp = await browser.newBrowserCDPSession();
    await cdp.send('Browser.setDownloadBehavior', { behavior: 'default' });
    await sleep(1500);
    let sw;
    for (const w of ctx.serviceWorkers()) if ((await w.evaluate(() => chrome.runtime.getManifest().name)) === 'Case Downloader') sw = w;
    const extId = sw.url().split('/')[2];

    // The situation from the screenshot: the tab is a browser page.
    const tabId = await sw.evaluate(async () => (await chrome.tabs.query({})).find(t => /^chrome:/.test(t.url || t.pendingUrl || '')).id);
    const pop = await ctx.newPage();
    await pop.goto(`chrome-extension://${extId}/popup.html?tab=${tabId}`);
    await sleep(500);
    check(/browser page/.test(await pop.textContent('#status')), 'warns straight away that the tab is a browser page');
    await pop.fill('#caseName', 'Test');
    await pop.click('#scan'); await sleep(800);
    const err = await pop.textContent('#status');
    console.log('  scan message:', err);
    check(/browser page/.test(err) && !/chrome:\/\//.test(err), 'scanning a browser page gives a plain-English message');

    // A link pasted into the case name box.
    const axon = 'http://127.0.0.1:8765/axon/download/f01e6d3a2?sig=FihwgjVTkQTvubGqUP97CqaZUz%2BjJnJJ8VWQYatjmYDydok%3D&version=1';
    await pop.fill('#caseName', axon);
    await sleep(300);
    check(await pop.inputValue('#caseName') === '' && (await pop.inputValue('#links')).includes('/axon/download/') &&
      await pop.$eval('#pasteBox', d => d.open), 'a link typed as the case name is moved to the links box');
    console.log('  message:', await pop.textContent('#status'));

    // A whole email pasted, with a direct link, a login-page link and a Drive folder.
    await pop.fill('#caseName', 'Kenosha County 2026-12');
    await pop.fill('#links', 'Hello,\nYour records are ready: ' + axon + '.\nAlso see (http://127.0.0.1:8765/expired/Report.pdf)\n' +
      'Folder: https://drive.google.com/drive/folders/1AbCdEfGhIjKlMnOpQrStUvWxYz123\nRegards, Records Unit');
    await pop.click('#downloadLinks'); await sleep(500);
    const msg = await pop.textContent('#status');
    console.log('  message:', msg);
    check(/Downloading 2 link/.test(msg) && /1 link\(s\) open a portal page/.test(msg), 'email text: 2 links downloaded, Drive folder flagged to open and scan');
    let jobs = [];
    for (let i = 0; i < 20; i++) {
      await sleep(1000);
      jobs = (await sw.evaluate(async () => (await chrome.storage.local.get('jobs')).jobs)) || [];
      if (jobs.length === 2 && jobs.every(j => ['done', 'failed'].includes(j.status))) break;
    }
    for (const j of jobs) console.log('  ', j.status, (j.savedAs || j.url).split('/').slice(-3).join('/'), j.error || '');
    const zip = path.join(DL, 'Case Downloads/Kenosha County 2026-12/Kenosha_Evidence_Package.zip');
    check(fs.existsSync(zip) && fs.statSync(zip).size === 2000000, 'Axon-style download link saved into the case folder with its real name');
    const bad = jobs.find(j => j.url.includes('/expired/'));
    check(bad && bad.status === 'failed' && /opens a web page/.test(bad.error), 'link that opens a login page explains what to do');
    await browser.close();
  } finally {
    proc.kill();
  }
  console.log(failures ? failures + ' check(s) FAILED' : 'All checks passed');
  process.exit(failures ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
