// On/off switch test. Start tests/fake_portal_server.py first, then: node tests/power.js
const { chromium } = require('playwright');
const fs = require('fs'), path = require('path'), { spawn } = require('child_process');
const EXT = path.resolve(__dirname, '../extension');
const DL = path.resolve(__dirname, 'out/odl'), UD = path.resolve(__dirname, 'out/oud');
const BASE = 'http://127.0.0.1:8765';
const sleep = ms => new Promise(r => setTimeout(r, ms));
let failures = 0;
const check = (ok, what) => { console.log((ok ? 'PASS ' : 'FAIL ') + what); if (!ok) failures++; };

(async () => {
  fs.rmSync(DL, { recursive: true, force: true }); fs.rmSync(UD, { recursive: true, force: true });
  fs.mkdirSync(DL, { recursive: true }); fs.mkdirSync(UD + '/Default', { recursive: true });
  fs.writeFileSync(UD + '/Default/Preferences', JSON.stringify({ download: { default_directory: DL, prompt_for_download: false } }));
  const proc = spawn(chromium.executablePath(), ['--headless=new', '--no-sandbox', '--remote-debugging-port=9339', '--user-data-dir=' + UD,
    '--disable-extensions-except=' + EXT, '--load-extension=' + EXT, '--no-first-run', '--no-proxy-server', 'about:blank'], { stdio: 'ignore' });
  try {
    await sleep(2500);
    const browser = await chromium.connectOverCDP('http://127.0.0.1:9339');
    const ctx = browser.contexts()[0];
    const cdp = await browser.newBrowserCDPSession();
    await cdp.send('Browser.setDownloadBehavior', { behavior: 'default' });
    await sleep(1500);
    let sw;
    for (const w of ctx.serviceWorkers()) if ((await w.evaluate(() => chrome.runtime.getManifest().name)) === 'Case Downloader') sw = w;
    const extId = sw.url().split('/')[2];
    const send = msg => sw.evaluate(m => handlers[m.type](m), msg);
    const jobs = async () => (await sw.evaluate(async () => (await chrome.storage.local.get('jobs')).jobs)) || [];
    const badge = () => sw.evaluate(() => chrome.action.getBadgeText({}));
    const portal = await ctx.newPage();
    await portal.goto(BASE + '/portal');
    const clickLink = async href => {
      await portal.evaluate(h => { const a = document.createElement('a'); a.href = h; a.download = ''; document.body.appendChild(a); a.click(); a.remove(); }, href);
      await sleep(2500);
    };

    // A file already downloaded in a case, and Capture mode on.
    await send({ type: 'addJobs', caseName: 'Power', items: [{ url: BASE + '/files/Already.mp4', name: 'Already.mp4' }] });
    await sleep(2500);
    await send({ type: 'setCapture', active: true, caseName: 'Power' });

    // Switch off.
    await send({ type: 'setEnabled', enabled: false });
    await sleep(500);
    check(await badge() === 'OFF', 'switched off: toolbar badge says OFF');

    await send({ type: 'addJobs', caseName: 'Power', items: [1, 2, 3].map(i => ({ url: BASE + '/files/Later' + i + '.mp4', name: 'Later' + i + '.mp4' })) });
    await sleep(3000);
    check((await jobs()).filter(j => j.name.startsWith('Later')).every(j => j.status === 'queued'), 'switched off: nothing downloads (files wait in the queue)');

    await clickLink(BASE + '/files/Normal_Download.pdf');
    check(fs.existsSync(path.join(DL, 'Normal_Download.pdf')), 'switched off: Capture mode stops, normal downloads go to the normal Downloads folder');

    await clickLink(BASE + '/files/Already.mp4');
    check(fs.existsSync(path.join(DL, 'Already.mp4')), 'switched off: no duplicate checks on your normal downloads');

    const pop = await ctx.newPage();
    await pop.goto(`chrome-extension://${extId}/popup.html`);
    await sleep(600);
    check(await pop.isVisible('#offCard') && !(await pop.isVisible('#mainUi')), 'popup shows the "Switched off" card');
    const dash = await ctx.newPage();
    await dash.goto(`chrome-extension://${extId}/dashboard.html`);
    await sleep(1500);
    check(/switched off/i.test(await dash.textContent('#banners')) && !(await dash.isChecked('#power')), 'dashboard shows it is switched off');

    // Switch on from the popup.
    await pop.click('#switchOn');
    await sleep(4000);
    check((await jobs()).filter(j => j.name.startsWith('Later')).every(j => j.status === 'done'), 'switched on: waiting files download straight away');
    check(['Later1.mp4', 'Later2.mp4', 'Later3.mp4'].every(f => fs.existsSync(path.join(DL, 'Case Downloads/Power', f))), 'switched on: files land in the case folder');
    check(await badge() === '', 'switched on: badge clears when nothing is left');
    await dash.screenshot({ path: path.join(__dirname, 'out/power-dash.png') });
    await browser.close();
  } finally {
    proc.kill();
  }
  console.log(failures ? failures + ' check(s) FAILED' : 'All checks passed');
  process.exit(failures ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
