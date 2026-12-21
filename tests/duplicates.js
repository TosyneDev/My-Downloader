// "Already downloaded" test. Start tests/fake_portal_server.py first, then: node tests/duplicates.js
const { chromium } = require('playwright');
const fs = require('fs'), path = require('path'), { spawn } = require('child_process');
const EXT = path.resolve(__dirname, '../extension');
const DL = path.resolve(__dirname, 'out/ddl'), UD = path.resolve(__dirname, 'out/dud');
const BASE = 'http://127.0.0.1:8765';
const CASE_DIR = path.join(DL, 'Case Downloads/Dup Case');
const sleep = ms => new Promise(r => setTimeout(r, ms));
let failures = 0;
const check = (ok, what) => { console.log((ok ? 'PASS ' : 'FAIL ') + what); if (!ok) failures++; };
const files = () => fs.existsSync(CASE_DIR) ? fs.readdirSync(CASE_DIR).filter(f => !f.endsWith('.crdownload')).sort() : [];

(async () => {
  fs.rmSync(DL, { recursive: true, force: true }); fs.rmSync(UD, { recursive: true, force: true });
  fs.mkdirSync(DL, { recursive: true }); fs.mkdirSync(UD + '/Default', { recursive: true });
  fs.writeFileSync(UD + '/Default/Preferences', JSON.stringify({ download: { default_directory: DL, prompt_for_download: false },
    profile: { default_content_setting_values: { automatic_downloads: 1 } } }));
  const proc = spawn(chromium.executablePath(), ['--headless=new', '--no-sandbox', '--remote-debugging-port=9336', '--user-data-dir=' + UD,
    '--disable-extensions-except=' + EXT, '--load-extension=' + EXT, '--no-first-run', '--no-proxy-server', 'about:blank'], { stdio: 'ignore' });
  try {
    await sleep(2500);
    const browser = await chromium.connectOverCDP('http://127.0.0.1:9336');
    const ctx = browser.contexts()[0];
    const cdp = await browser.newBrowserCDPSession();
    await cdp.send('Browser.setDownloadBehavior', { behavior: 'default' });
    await sleep(1500);
    let sw;
    for (const w of ctx.serviceWorkers()) if ((await w.evaluate(() => chrome.runtime.getManifest().name)) === 'Case Downloader') sw = w;
    const extId = sw.url().split('/')[2];
    const send = msg => sw.evaluate(m => handlers[m.type](m), msg);
    const jobs = async () => (await sw.evaluate(async () => (await chrome.storage.local.get('jobs')).jobs)) || [];
    const waitIdle = async () => {
      for (let i = 0; i < 30; i++) {
        await sleep(700);
        if ((await jobs()).every(j => !['queued', 'starting', 'active'].includes(j.status))) return;
      }
    };
    // Click a link on the portal page, the way a person would.
    const portal = await ctx.newPage();
    await portal.goto(BASE + '/portal');
    const clickLink = async href => {
      await portal.evaluate(h => { const a = document.createElement('a'); a.href = h; a.download = ''; document.body.appendChild(a); a.click(); a.remove(); }, href);
      await sleep(2500);
    };

    // 1. Download 3 files.
    const three = [1, 2, 3].map(i => ({ url: `${BASE}/files/BWC_Officer${i}_2026-11-0${i + 1}.mp4`, name: `BWC_Officer${i}_2026-11-0${i + 1}.mp4` }));
    await send({ type: 'addJobs', caseName: 'Dup Case', items: three });
    await waitIdle();
    check(files().length === 3, 'first download: 3 files saved');

    // 2. Scan the portal again: those 3 are tagged and unticked.
    const tabId = await sw.evaluate(async () => (await chrome.tabs.query({})).find(t => (t.url || '').includes('/portal')).id);
    const pop = await ctx.newPage();
    await pop.goto(`chrome-extension://${extId}/popup.html?tab=${tabId}`);
    await pop.fill('#caseName', 'Dup Case');
    await pop.click('#deepScan');
    await pop.click('#scan');
    await pop.waitForFunction(() => /Scan complete/.test(document.getElementById('status').textContent));
    const tagged = await pop.$$eval('#list li', l => l.filter(li => li.querySelector('b.dup')).map(li => [li.querySelector('span').textContent, li.querySelector('b.dup').textContent, li.querySelector('input').checked]));
    console.log('  tagged:', JSON.stringify(tagged));
    check(tagged.length === 3 && tagged.every(t => t[1] === 'Already downloaded' && t[2] === false), 'scan tags the 3 as "Already downloaded" and unticks them');
    console.log('  popup:', await pop.textContent('#status'));
    await pop.screenshot({ path: path.join(__dirname, 'out/dup-popup.png') });

    // 3. Add them again on purpose (ticking them, with a new link token like Axon): rejected with the reason.
    const r = await send({ type: 'addJobs', caseName: 'Dup Case', items: three.map(t => ({ url: t.url + '?token=new', name: t.name })) });
    console.log('  reason:', r.rejected[0] && r.rejected[0].reason);
    check(r.added === 0 && r.rejected.length === 3 && /^Already downloaded: saved as Case Downloads\/Dup Case\/BWC_Officer1/.test(r.rejected[0].reason),
      'downloading them again is rejected with "Already downloaded" and where the file is');

    // 4. Capture mode on, file clicked again on the portal: canceled, no second copy.
    await send({ type: 'setCapture', active: true, caseName: 'Dup Case' });
    await clickLink(three[0].url + '?again=1');
    check(files().length === 3 && !files().some(f => / \(1\)/.test(f)), 'capture mode: clicking a downloaded file again is canceled (no copy made)');

    // 5. Capture mode off, the exact same link clicked: still rejected.
    await send({ type: 'setCapture', active: false });
    await clickLink(three[1].url);
    const inDownloads = fs.readdirSync(DL).filter(f => /BWC_Officer2/.test(f));
    check(inDownloads.length === 0, 'normal download of a link already saved in a case is canceled');

    // 6. Same name but a different size is a different file: allowed.
    await send({ type: 'setCapture', active: true, caseName: 'Dup Case' });
    await clickLink(BASE + '/sized/1000/Same_Name.mp4');
    await clickLink(BASE + '/sized/1000/Same_Name.mp4?again');
    await clickLink(BASE + '/sized/2000/Same_Name.mp4');
    const same = files().filter(f => f.startsWith('Same_Name'));
    console.log('  same-name files:', same);
    check(same.length === 2, 'same name and same size rejected, same name but different size kept');
    await send({ type: 'setCapture', active: false });

    // 7. Dashboard shows the rejected files with the reason.
    const dash = await ctx.newPage();
    await dash.goto(`chrome-extension://${extId}/dashboard.html`);
    await sleep(1500);
    await dash.click('[data-station="duplicate"]');
    await sleep(1200);
    const rows = await dash.$$eval('tr', t => t.map(r => r.innerText.replace(/\s+/g, ' ')).filter(x => /Already downloaded/.test(x)));
    console.log('  dashboard rows:\n   ' + rows.join('\n   '));
    const stats = await dash.$eval('#stations', e => e.innerText.replace(/\s+/g, ' ')) + ' | ' + await dash.textContent('#doneMsg');
    console.log('  stats:', stats);
    const done = (await jobs()).filter(j => j.status === 'done').map(j => j.name);
    check(three.every(t => done.includes(t.name)), 'the original downloads stay marked "Done"');
    const names = rows.map(r => r.split(' ')[0]);
    check(new Set(names).size === names.length, 'each rejected file appears once, with a count');
    check(rows.length >= 4 && /4 Already downloaded/.test(stats) && /All files complete/.test(stats), 'dashboard lists rejected files with "Already downloaded" and the case still shows complete');
    await dash.screenshot({ path: path.join(__dirname, 'out/dup-dash.png'), fullPage: true });

    // 8. "Download anyway" on a rejected row downloads it again (e.g. the file was deleted).
    fs.rmSync(path.join(CASE_DIR, three[2].name));
    const dupRow = (await jobs()).find(j => j.status === 'duplicate' && j.name === three[2].name);
    const ok = await send({ type: 'downloadAnyway', jobId: dupRow.id });
    await waitIdle();
    check(ok && fs.existsSync(path.join(CASE_DIR, three[2].name)), '"Download anyway" gets a deleted file back');

    // 9. Popup: ticking an "Already downloaded" file asks first; Cancel skips it.
    let asked = '';
    pop.once('dialog', d => { asked = d.message(); d.dismiss(); });
    await pop.click('#scan');
    await pop.waitForFunction(() => /Scan complete/.test(document.getElementById('status').textContent));
    await pop.click('#selectNone');
    await pop.$$eval('#list li', l => { const li = l.find(x => x.querySelector('b.dup')); li.querySelector('input').click(); });
    await pop.click('#download');
    await sleep(800);
    console.log('  popup after cancel:', await pop.textContent('#status'));
    check(/ALREADY DOWNLOADED/.test(asked) && /REJECTED 1 \(Already downloaded\)/.test(await pop.textContent('#status')),
      'popup asks before downloading an already-downloaded file, and Cancel rejects it');

    await browser.close();
  } finally {
    proc.kill();
  }
  console.log(failures ? failures + ' check(s) FAILED' : 'All checks passed');
  process.exit(failures ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
