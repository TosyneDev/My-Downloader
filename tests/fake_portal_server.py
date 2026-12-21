import http.server, os, sys, threading, time
hits = {}
class H(http.server.BaseHTTPRequestHandler):
    def log_message(self,*a): pass
    def do_GET(self):
        p = self.path.split('?')[0]
        if p == '/portal':
            links = ''.join(f'<li><a href="/files/BWC_Officer{i}_2026-11-0{i%9+1}.mp4">Officer {i} bodycam</a></li>' for i in range(1,13))
            body = f'''<html><head><title>Case 26-1234 Records</title></head><body><h1>Release</h1><ul>{links}
            <li><a href="/files/Incident_Report.pdf">Incident report</a></li>
            <li><a href="/getfile?id=77">911 call audio</a></li>
            <li><a href="/flaky/Dashcam_Unit4.mp4">Dashcam (flaky server)</a></li>
            <li><a href="/about">About</a></li></ul>
            <button onclick="location.href='/btn/clip_{1}.mp4'">Download</button>
            <button onclick="window.open('/btn/clip_2.mp4')">Download</button>
            <button>Download all</button></body></html>'''.encode()
            self.send_response(200); self.send_header('Content-Type','text/html'); self.end_headers(); self.wfile.write(body); return
        if p == '/long':
            rows = ''.join(f'<div style="height:30px"><a href="/tiny/Long_{i:04d}.mp4">Long_{i:04d}.mp4</a></div>' for i in range(1000))
            body = ('<html><head><title>Long portal</title></head><body>' + rows + '</body></html>').encode()
            self.send_response(200); self.send_header('Content-Type','text/html'); self.end_headers(); self.wfile.write(body); return
        if p == '/lazy':
            # A list that only keeps the visible rows on the page (like Google Drive or Axon).
            body = '''<html><head><title>Lazy portal</title></head><body>
            <div id="box" style="height:300px;overflow:auto;border:1px solid #ccc"><div id="inner" style="position:relative"></div></div>
            <script>
            const N=150, H=30, box=document.getElementById('box'), inner=document.getElementById('inner');
            inner.style.height=(N*H)+'px';
            function draw(){ const first=Math.floor(box.scrollTop/H), last=Math.min(N,first+12); inner.innerHTML='';
              for(let i=first;i<last;i++){ const a=document.createElement('a'); a.href='/files/Lazy_'+String(i).padStart(3,'0')+'.mp4';
                a.textContent='Lazy '+i; a.style.cssText='position:absolute;top:'+(i*H)+'px;display:block;height:'+H+'px'; inner.appendChild(a);} }
            box.addEventListener('scroll', draw); draw();
            </script></body></html>'''.encode()
            self.send_response(200); self.send_header('Content-Type','text/html'); self.end_headers(); self.wfile.write(body); return
        if p.startswith('/axon/download/'):
            # Like an Axon "download" link from an email: a signed link that sends a ZIP.
            data = os.urandom(2_000_000)
            self.send_response(200); self.send_header('Content-Type','application/zip'); self.send_header('Content-Disposition','attachment; filename="Kenosha_Evidence_Package.zip"'); self.send_header('Content-Length',str(len(data))); self.end_headers(); self.wfile.write(data); return
        if p.startswith('/sized/'):
            # /sized/<bytes>/<name>: same file name, chosen size.
            _, _, n, name = p.split('/', 3)
            data = os.urandom(int(n))
            self.send_response(200); self.send_header('Content-Type','video/mp4'); self.send_header('Content-Disposition','attachment; filename="'+name+'"'); self.send_header('Content-Length',str(len(data))); self.end_headers(); self.wfile.write(data); return
        if p.startswith('/medium/'):
            # 3 MB sent over about 1.5 seconds.
            self.send_response(200); self.send_header('Content-Type','application/octet-stream'); self.send_header('Content-Disposition','attachment'); self.send_header('Content-Length','3000000'); self.end_headers()
            try:
                for _ in range(30):
                    self.wfile.write(os.urandom(100_000)); time.sleep(0.05)
            except Exception:
                pass
            return
        if p.startswith('/tiny/'):
            self.send_response(200); self.send_header('Content-Type','application/octet-stream'); self.send_header('Content-Disposition','attachment'); self.send_header('Content-Length','10'); self.end_headers(); self.wfile.write(b'0123456789'); return
        if p.startswith('/slow/'):
            # A slow, large file, to see downloads in progress.
            total = 40_000_000
            self.send_response(200); self.send_header('Content-Type','video/mp4'); self.send_header('Content-Disposition','attachment'); self.send_header('Content-Length',str(total)); self.end_headers()
            try:
                for _ in range(total // 100_000):
                    self.wfile.write(os.urandom(100_000)); time.sleep(0.05)
            except Exception:
                pass
            return
        if p.startswith('/expired/'):
            # Session ended: the server answers with a login page instead of the file.
            body = b'<html><body>Your session has expired. Please sign in.</body></html>'
            self.send_response(200); self.send_header('Content-Type','text/html'); self.send_header('Content-Disposition','attachment'); self.end_headers(); self.wfile.write(body); return
        if p.startswith('/forbidden/'):
            self.send_response(403); self.end_headers(); return
        if p.startswith('/stall/'):
            hits[p] = hits.get(p,0)+1
            if hits[p] == 1:
                # Sends part of the file, then hangs forever.
                self.send_response(200); self.send_header('Content-Type','application/octet-stream'); self.send_header('Content-Disposition','attachment'); self.send_header('Content-Length','3000000'); self.end_headers()
                self.wfile.write(os.urandom(100_000)); self.wfile.flush()
                time.sleep(120); return
        if p.startswith('/flaky/'):
            hits[p] = hits.get(p,0)+1
            if hits[p] <= 2:
                self.send_response(503); self.end_headers(); return
        if p == '/getfile':
            data = os.urandom(200_000)
            self.send_response(200); self.send_header('Content-Type','audio/mpeg'); self.send_header('Content-Disposition','attachment; filename="911_Call.mp3"'); self.send_header('Content-Length',str(len(data))); self.end_headers(); self.wfile.write(data); return
        if p.startswith(('/files/','/flaky/','/btn/','/fresh/','/stall/')):
            data = os.urandom(3_000_000)
            self.send_response(200); self.send_header('Content-Type','application/octet-stream'); self.send_header('Content-Disposition','attachment'); self.send_header('Content-Length',str(len(data))); self.end_headers(); self.wfile.write(data); return
        self.send_response(404); self.end_headers()
http.server.ThreadingHTTPServer(('127.0.0.1',8765),H).serve_forever()
