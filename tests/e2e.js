// End-to-end test. Start tests/fake_portal_server.py first, then: node tests/e2e.js
const { chromium } = require('playwright');
const fs = require('fs'), path = require('path'), { spawn } = require('child_process');
const EXT = path.resolve(__dirname, '../extension');
const DL = path.resolve(__dirname,'out/dl'); const UD = path.resolve(__dirname,'out/ud');
fs.rmSync(DL,{recursive:true,force:true}); fs.rmSync(UD,{recursive:true,force:true});
fs.mkdirSync(DL,{recursive:true}); fs.mkdirSync(UD+'/Default',{recursive:true});
fs.writeFileSync(UD+'/Default/Preferences', JSON.stringify({download:{default_directory:DL,prompt_for_download:false},profile:{default_content_setting_values:{automatic_downloads:1}}}));
const exe = chromium.executablePath();
const proc = spawn(exe, ['--headless=new','--no-sandbox','--remote-debugging-port=9333','--user-data-dir='+UD,
  '--disable-extensions-except='+EXT,'--load-extension='+EXT,'--no-first-run','--no-proxy-server','about:blank'], {stdio:'ignore'});
const sleep = ms => new Promise(r=>setTimeout(r,ms));
(async()=>{
  await sleep(2500);
  const browser = await chromium.connectOverCDP('http://127.0.0.1:9333');
  const ctx = browser.contexts()[0]; const cdp = await browser.newBrowserCDPSession(); await cdp.send('Browser.setDownloadBehavior',{behavior:'default'});
  await sleep(1500); console.log(ctx.serviceWorkers().map(w=>w.url())); let sw; for (const w of ctx.serviceWorkers()) { if ((await w.evaluate(()=>chrome.runtime.getManifest().name))==='Case Downloader') sw=w; }
  const extId = sw.url().split('/')[2];
  console.log('ext', extId);
  const portal = await ctx.newPage(); await portal.goto('http://127.0.0.1:8765/portal');
  const tabId = await sw.evaluate(async()=> (await chrome.tabs.query({})).find(t=>t.url.includes('8765')).id);
  const pop = await ctx.newPage(); pop.on('dialog', d=>d.accept()); pop.on('pageerror', e=>console.log('popup error', e.message));
  await pop.goto(`chrome-extension://${extId}/popup.html?tab=${tabId}`);
  await pop.fill('#caseName','Springfield Traffic Stop: 26/1234');
  await pop.click('#scan'); await sleep(800);
  console.log('portal:', await pop.textContent('#portal'), await pop.textContent('#count'));
  console.log('items:', await pop.$$eval('#list li', l=>l.map(x=>x.innerText.replace(/\s+/g,' '))));
  console.log('filters:', await pop.$$eval('#filters button', l=>l.map(x=>x.innerText)));
  await pop.click('#download'); await sleep(500);
  console.log('status:', await pop.textContent('#status'));
  // queued files are now tagged and unticked, so they cannot be added twice
  const tags = await pop.$$eval('#list li b.dup', l => l.map(x => x.textContent));
  console.log('tagged after queueing:', tags.length, tags[0], '| download button:', await pop.textContent('#download'));
  const dash = await ctx.newPage(); dash.on('pageerror', e=>console.log('dash error', e.message));
  await dash.goto(`chrome-extension://${extId}/dashboard.html`);
  for (let i=0;i<40;i++){ await sleep(1000); const t = await dash.textContent('#cases .stats:nth-of-type(2), .case .stats + .bar + .stats').catch(()=> ''); const s = await dash.$eval('.case', e=>e.querySelectorAll('.stats')[1].textContent).catch(()=> ''); if(i%3==0) console.log(s); if (s.includes('ALL FILES COMPLETE')) break; }
  // click-all test with capture
  await pop.fill('#caseName','Button Case');
  await pop.dispatchEvent('#caseName','input');
  await pop.click('#clickAll'); await sleep(6000);
  const st = await sw.evaluate(async()=> (await chrome.storage.local.get('jobs')).jobs.map(j=>[j.folder,j.status,j.attempts,j.error||'',(j.savedAs||'').split('/').slice(-3).join('/')]));
  console.log(st.map(x=>x.join(' | ')).join('\n'));
  await dash.screenshot({path:path.join(__dirname,'out/dash.png'), fullPage:true});
  await pop.screenshot({path:path.join(__dirname,'out/pop.png')});
  console.log(require('child_process').execSync('find '+DL+' -type f | sort').toString());
  await browser.close(); proc.kill();
})().catch(e=>{console.error(e); proc.kill(); process.exit(1)});
