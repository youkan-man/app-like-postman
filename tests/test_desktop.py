"""Exercise the desktop sidecar as a separate process, using real loopback HTTP."""
from __future__ import annotations

import base64
from concurrent.futures import ThreadPoolExecutor
import http.client
import json
import os
from pathlib import Path
import queue
import socket
import subprocess
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


ROOT = Path(__file__).resolve().parents[1]
BACKEND_COMMAND = ([str(Path(os.environ["MINIPOST_TEST_BACKEND"]).resolve())]
                   if os.environ.get("MINIPOST_TEST_BACKEND") else
                   [sys.executable, "-u", str(ROOT / "desktop" / "server.py")])
TOKEN = "desktop-integration-test-" + "a" * 40
DESKTOP_ORIGIN = "minipost://app"
WORKSPACE = {
    "kind": "minipost.workspace",
    "version": 1,
    "workspace": {
        "version": 2,
        "collections": [],
        "environments": [],
        "globals": [{"key": "desktop-test", "value": "保存した値"}],
        "tabs": [],
        "activeId": "",
        "environmentId": "",
        "history": [],
        "revisions": {},
    },
    "layout": {"layout": {"sidebar": 260}},
}


class EchoHandler(BaseHTTPRequestHandler):
    def log_message(self, *_args):
        pass

    def do_POST(self):
        body = self.rfile.read(int(self.headers.get("Content-Length", 0)))
        result = json.dumps({
            "method": self.command,
            "path": self.path,
            "headers": dict(self.headers),
            "body_base64": base64.b64encode(body).decode("ascii"),
        }).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(result)))
        self.end_headers()
        self.wfile.write(result)


class Sidecar:
    """Keep stdin open until close(), just as the Electron parent does."""

    def __init__(self, data_dir, cwd, token=TOKEN):
        self.token = token
        self.log = tempfile.TemporaryFile(mode="w+b")
        self.process = subprocess.Popen(
            BACKEND_COMMAND,
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=self.log,
            cwd=cwd, env={**os.environ, "PYTHONUNBUFFERED": "1"},
        )
        self.process.stdin.write(json.dumps({
            "token": token, "data_dir": str(data_dir),
        }).encode("utf-8") + b"\n")
        self.process.stdin.flush()
        ready = queue.Queue()
        threading.Thread(target=lambda: ready.put(self.process.stdout.readline()), daemon=True).start()
        try:
            line = ready.get(timeout=15)
            if not line:
                raise AssertionError("Desktop sidecar exited before reporting its listening port")
            self.ready = json.loads(line)
            self.port = self.ready["port"]
            if not isinstance(self.port, int) or not 0 < self.port <= 65535:
                raise AssertionError("Invalid desktop sidecar listening port")
        except Exception:
            self.process.kill()
            self.process.wait(timeout=5)
            self.log.seek(0)
            details = self.log.read().decode("utf-8", errors="replace")
            self.dispose()
            raise AssertionError("Desktop sidecar startup failed:\n" + details) from None

    def request(self, method, path, body=None, headers=None, authenticated=True):
        combined = {"Origin": DESKTOP_ORIGIN}
        if authenticated:
            combined["X-MiniPost-Desktop-Token"] = self.token
        if isinstance(body, dict):
            body = json.dumps(body, ensure_ascii=False).encode("utf-8")
            combined["Content-Type"] = "application/json"
        combined.update(headers or {})
        for key in list(combined):
            if combined[key] is None:
                del combined[key]
        connection = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        try:
            connection.request(method, path, body, combined)
            response = connection.getresponse()
            return response.status, {key.lower(): value for key, value in response.getheaders()}, response.read()
        finally:
            connection.close()

    def json(self, method, path, body=None, **kwargs):
        status, headers, raw = self.request(method, path, body, **kwargs)
        return status, json.loads(raw)

    def close(self):
        if self.process.poll() is None:
            self.process.stdin.close()
            try:
                code = self.process.wait(timeout=10)
            except subprocess.TimeoutExpired:
                self.process.kill()
                self.process.wait(timeout=5)
                self.dispose()
                raise AssertionError("Desktop sidecar did not stop after its parent's stdin closed") from None
        code = self.process.returncode
        if code != 0:
            self.log.seek(0)
            details = self.log.read().decode("utf-8", errors="replace")
            self.dispose()
            raise AssertionError(f"Desktop sidecar exited with {code}:\n{details}")
        self.dispose()

    def dispose(self):
        if self.process.stdin and not self.process.stdin.closed:
            self.process.stdin.close()
        self.process.stdout.close()
        self.log.close()


class DesktopSidecarTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="minipost-desktop-test-")
        self.base = Path(self.temp.name)
        # Launch outside the source directory, like a packaged desktop app.
        self.cwd = self.base / "launch directory"
        self.cwd.mkdir()
        self.data_dir = self.base / "MiniPost 保存データ"
        self.instances = []

    def start(self, token=TOKEN):
        process = Sidecar(self.data_dir, self.cwd, token)
        self.instances.append(process)
        return process

    def stop(self, process):
        self.instances.remove(process)
        process.close()

    def tearDown(self):
        try:
            for process in self.instances:
                process.close()
        finally:
            self.temp.cleanup()

    def test_startup_serves_bundled_assets_without_creating_workspace(self):
        process = self.start()
        self.assertTrue(process.ready.get("version"))
        status, health = process.json("GET", "/api/health")
        self.assertEqual(status, 200)
        self.assertTrue(health["ok"])
        self.assertTrue(health["uploads"]["progress"])
        status, headers, body = process.request("GET", "/")
        self.assertEqual(status, 200)
        self.assertIn(b"MiniPost", body)
        self.assertIn(b"assets/app.js", body)
        for path in ["/assets/app.js", "/assets/storage.mjs", "/assets/script-worker.mjs"]:
            with self.subTest(path=path):
                status, headers, body = process.request("GET", path)
                self.assertEqual(status, 200)
                self.assertIn("javascript", headers.get("content-type", ""))
                self.assertTrue(body)
        self.assertFalse((self.data_dir / "workspace.json").exists())
        self.assertFalse((self.cwd / ".minipost").exists())

    def test_parallel_module_requests_all_complete(self):
        process = self.start()
        paths = ["/assets/app.js", "/assets/storage.mjs", "/assets/script-worker.mjs"]
        ready = threading.Barrier(32)

        def request_module(number):
            ready.wait(timeout=10)
            return process.request("GET", paths[number % len(paths)])

        with ThreadPoolExecutor(max_workers=32) as workers:
            responses = list(workers.map(request_module, range(32)))
        for status, headers, body in responses:
            self.assertEqual(status, 200)
            self.assertIn("javascript", headers.get("content-type", ""))
            self.assertTrue(body)

    def test_api_and_assets_require_the_private_desktop_token(self):
        process = self.start()
        for path in ["/", "/assets/app.js", "/api/health", "/api/workspace"]:
            with self.subTest(path=path):
                self.assertEqual(process.request("GET", path, authenticated=False)[0], 403)
                self.assertEqual(process.request("GET", path, headers={
                    "X-MiniPost-Desktop-Token": "wrong-token",
                })[0], 403)
        self.assertEqual(process.request("HEAD", "/assets/app.js", authenticated=False)[0], 403)
        self.assertEqual(process.request("HEAD", "/assets/app.js")[0], 200)

    def test_untrusted_host_and_origin_cannot_read_or_write(self):
        process = self.start()
        for headers in [
            {"Host": "untrusted.example"},
            {"Host": f"localhost:{process.port}"},
            {"Origin": "https://untrusted.example"},
            {"Origin": "null"},
            {"Origin": "minipost://different"},
            {"Sec-Fetch-Site": "cross-site"},
        ]:
            with self.subTest(headers=headers):
                self.assertEqual(process.request("GET", "/api/health", headers=headers)[0], 403)
                self.assertEqual(process.request("POST", "/api/workspace", WORKSPACE, headers=headers)[0], 403)
        self.assertFalse((self.data_dir / "workspace.json").exists())
        self.assertEqual(process.request("GET", "/api/health", headers={"Origin": None})[0], 200)

    def test_explicit_save_survives_restart_and_rotates_token(self):
        process = self.start()
        self.assertEqual(process.json("GET", "/api/workspace")[0], 404)
        status, result = process.json("POST", "/api/workspace", WORKSPACE)
        self.assertEqual(status, 200, result)
        self.assertTrue(result["ok"])
        self.assertTrue((self.data_dir / "workspace.json").is_file())
        self.assertEqual(process.json("GET", "/api/workspace")[1], WORKSPACE)
        saved = (self.data_dir / "workspace.json").read_bytes()
        self.stop(process)
        restarted = self.start("desktop-restarted-token-" + "b" * 40)
        self.assertEqual(restarted.json("GET", "/api/workspace")[1], WORKSPACE)
        self.assertEqual((self.data_dir / "workspace.json").read_bytes(), saved)
        self.assertEqual(restarted.request("GET", "/api/workspace", headers={
            "X-MiniPost-Desktop-Token": TOKEN,
        })[0], 403)
        self.assertFalse((self.cwd / ".minipost").exists())

    def test_authenticated_request_and_binary_upload_reach_real_http_target(self):
        target = ThreadingHTTPServer(("127.0.0.1", 0), EchoHandler)
        worker = threading.Thread(target=target.serve_forever, daemon=True)
        worker.start()
        try:
            process = self.start()
            url = f"http://127.0.0.1:{target.server_port}/echo?repeat=1&repeat=2"
            content = "MiniPost デスクトップ".encode("utf-8")
            status, result = process.json("POST", "/api/request", {
                "url": url, "method": "POST", "body": content.decode("utf-8"),
                "headers": [{"key": "Content-Type", "value": "text/plain; charset=utf-8"}],
            })
            self.assertEqual(status, 200, result)
            self.assertEqual(result["status"], 200)
            echoed = json.loads(result["body"])
            self.assertEqual(base64.b64decode(echoed["body_base64"]), content)
            self.assertEqual(echoed["path"], "/echo?repeat=1&repeat=2")
            self.assertNotIn("x-minipost-desktop-token", {key.lower() for key in echoed["headers"]})

            binary = bytes(range(256)) * 1025
            status, upload = process.json("POST", "/api/uploads", {"sizes": [len(binary)]})
            self.assertEqual(status, 201, upload)
            identifier = upload["upload_id"]
            status, result = process.json("POST", f"/api/uploads/{identifier}/0", binary, headers={
                "Content-Type": "application/octet-stream", "X-MiniPost-Offset": "0",
            })
            self.assertEqual(status, 200, result)
            self.assertEqual(result["offset"], len(binary))
            status, result = process.json("POST", "/api/request", {
                "url": url, "method": "POST", "upload_id": identifier, "body_upload": 0,
            })
            self.assertEqual(status, 200, result)
            self.assertEqual(base64.b64decode(json.loads(result["body"])["body_base64"]), binary)
            self.assertEqual(process.json("GET", f"/api/uploads/{identifier}/progress")[0], 404)
            self.assertFalse((self.data_dir / "workspace.json").exists())
        finally:
            target.shutdown()
            target.server_close()
            worker.join(timeout=3)

    def test_closing_parent_pipe_stops_listening(self):
        process = self.start()
        port = process.port
        self.stop(process)
        with socket.socket() as connection:
            connection.settimeout(2)
            self.assertNotEqual(connection.connect_ex(("127.0.0.1", port)), 0)

    def test_exit_removes_unclaimed_upload_data(self):
        process = self.start()
        status, upload = process.json("POST", "/api/uploads", {"sizes": [4096]})
        self.assertEqual(status, 201, upload)
        status, result = process.json("POST", f'/api/uploads/{upload["upload_id"]}/0', b"x" * 4096,
                                      headers={"Content-Type": "application/octet-stream", "X-MiniPost-Offset": "0"})
        self.assertEqual(status, 200, result)
        self.stop(process)
        self.assertEqual(list((self.data_dir / "uploads").iterdir()), [])
        self.assertFalse((self.data_dir / "workspace.json").exists())

    def test_invalid_startup_configuration_fails_without_serving(self):
        invalid = [
            b"", b"not JSON\n", b"{}\n",
            json.dumps({"token": "short", "data_dir": str(self.data_dir)}).encode() + b"\n",
            json.dumps({"token": TOKEN, "data_dir": "relative-directory"}).encode() + b"\n",
        ]
        for config in invalid:
            with self.subTest(config=config):
                result = subprocess.run(
                    BACKEND_COMMAND,
                    input=config, capture_output=True, cwd=self.cwd, timeout=10,
                )
                self.assertNotEqual(result.returncode, 0)
                self.assertNotIn(b'"port"', result.stdout)
                self.assertNotIn(TOKEN.encode(), result.stdout + result.stderr)
        self.assertFalse((self.data_dir / "workspace.json").exists())


if __name__ == "__main__":
    unittest.main()
