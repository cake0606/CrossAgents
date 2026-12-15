"""Isolated lifecycle test using a loopback HTTP stub and temporary sidecars (Unix)."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time

def wait_for(predicate):
    for _ in range(100):
        if predicate():
            return
        time.sleep(0.1)
    raise AssertionError("node service did not reach its expected state")

def script(path, source):
    path.write_text("#!" + sys.executable + "\n" + source)
    path.chmod(0o700)

with tempfile.TemporaryDirectory() as tmp:
    root = Path(tmp)
    exe = root / "crossagents-tauri"
    shutil.copy2(sys.argv[1], exe)
    script(root / "crossagents-link", """
import http.server, json, sys
assert sys.stdin.readline().strip() == 'fixture'
class Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200)
        self.end_headers()
server = http.server.HTTPServer(('127.0.0.1', 0), Handler)
print(json.dumps({'event':'listening', 'port':server.server_port}), flush=True)
server.serve_forever()
""")
    script(root / "crossagents", """
import os, sys, time
from pathlib import Path
assert os.environ["CROSSAGENTS_NODE_TOKEN"] == 'fixture'
Path(__file__).with_suffix('.started').open('a').write(str(os.getpid())+'\\n')
print('node connected to fixture', file=sys.stderr, flush=True)
time.sleep(45)
""")
    pairing = dict(via="link", link=dict(endpoint="fixture",addrs=[]), target=dict(host="localhost"),
                   deviceName="test", deviceId="test", pairedAt="1")
    config = root / "remote-v1.json"
    config.write_text(json.dumps(dict(remote=True, pairing=pairing, share_node=True)))
    status = root / "node-service.status"
    args = [str(exe),"--crossagents-node-service",str(config)]
    data = json.dumps([pairing,"fixture"]).encode()
    first = subprocess.Popen(args,stdin=subprocess.PIPE)
    try:
        first.stdin.write(data)
        first.stdin.close()
        wait_for(lambda: status.exists() and status.read_text()=="connected")
        subprocess.run(args,input=data,timeout=5,check=True)
        assert len((root/"crossagents.started").read_text().splitlines())==1
        config.write_text(json.dumps(dict(remote=True,pairing=pairing,share_node=False)))
        assert first.wait(8)==0
        assert status.read_text()=="disabled"
    finally:
        if first.poll() is None:
            config.unlink(missing_ok=True)
            first.wait(8)
    print("Node service passed: independent tunnel, single owner, stop on disable")
