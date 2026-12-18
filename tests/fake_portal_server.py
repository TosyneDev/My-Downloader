import http.server, os, sys, threading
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
        if p.startswith('/flaky/'):
            hits[p] = hits.get(p,0)+1
            if hits[p] <= 2:
                self.send_response(503); self.end_headers(); return
        if p == '/getfile':
            data = os.urandom(200_000)
            self.send_response(200); self.send_header('Content-Type','audio/mpeg'); self.send_header('Content-Disposition','attachment; filename="911_Call.mp3"'); self.send_header('Content-Length',str(len(data))); self.end_headers(); self.wfile.write(data); return
        if p.startswith(('/files/','/flaky/','/btn/')):
            data = os.urandom(3_000_000)
            self.send_response(200); self.send_header('Content-Type','application/octet-stream'); self.send_header('Content-Disposition','attachment'); self.send_header('Content-Length',str(len(data))); self.end_headers(); self.wfile.write(data); return
        self.send_response(404); self.end_headers()
http.server.ThreadingHTTPServer(('127.0.0.1',8765),H).serve_forever()
