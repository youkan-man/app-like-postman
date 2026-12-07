"""Private, packaged MiniPost backend owned by the desktop main process.

The first stdin line supplies the per-launch capability and the persistent data
directory. Closing that pipe stops the server, including when the parent exits
unexpectedly. No credential is placed in argv, a URL, or the readiness message.
"""
from __future__ import annotations

import hmac
import json
import os
from pathlib import Path
import re
import signal
import ssl
import sys
import tempfile
import threading
import traceback


APP_ORIGIN = "minipost://app"
CONFIG_LIMIT = 65536
RESOURCE_ROOT = Path(getattr(sys, "_MEIPASS", Path(__file__).resolve().parents[1]))
if not getattr(sys, "frozen", False):
    sys.path.insert(0, str(RESOURCE_ROOT))


def read_configuration(stream):
    line = stream.readline(CONFIG_LIMIT + 1)
    if not line or len(line) > CONFIG_LIMIT or not line.endswith(b"\n"):
        raise ValueError("Desktop startup configuration is missing or too large.")
    value = json.loads(line)
    if not isinstance(value, dict):
        raise ValueError("Desktop startup configuration must be an object.")
    token = value.get("token")
    if not isinstance(token, str) or not re.fullmatch(r"[A-Za-z0-9_-]{32,512}", token):
        raise ValueError("Desktop startup capability is invalid.")
    directory = value.get("data_dir")
    if not isinstance(directory, str) or not directory or not Path(directory).is_absolute():
        raise ValueError("Desktop data directory must be an absolute path.")
    return token, Path(directory).resolve()


def make_handler(base_handler):
    class DesktopHandler(base_handler):
        # Windows MIME registry settings must not turn ES modules into text/plain.
        extensions_map = {
            **base_handler.extensions_map,
            ".js": "text/javascript",
            ".mjs": "text/javascript",
            ".css": "text/css",
            ".json": "application/json",
        }

        def parse_request(self):
            if not super().parse_request():
                return False
            hosts = self.headers.get_all("Host", [])
            tokens = self.headers.get_all("X-MiniPost-Desktop-Token", [])
            origins = self.headers.get_all("Origin", [])
            expected_host = f"127.0.0.1:{self.server.server_port}"
            supplied_token = tokens[0] if len(tokens) == 1 else ""
            valid_token = supplied_token.isascii() and hmac.compare_digest(
                supplied_token, self.server.desktop_token
            )
            if (
                hosts != [expected_host]
                or not valid_token
                or (origins and origins != [APP_ORIGIN])
                or self.headers.get("Sec-Fetch-Site") == "cross-site"
            ):
                self.close_connection = True
                self.send_json(403, {"ok": False, "error": "Desktop access denied."})
                return False

            # The existing web backend validates same-origin writes using its
            # own HTTP Host. Normalize only after the desktop boundary succeeds.
            if origins:
                del self.headers["Origin"]
                self.headers["Origin"] = "http://" + expected_host
            del self.headers["X-MiniPost-Desktop-Token"]
            return True

        def list_directory(self, path):
            self.send_error(404)
            return None

        def send_json(self, status, value):
            if status >= 500 and sys.exc_info()[0] is not None:
                traceback.print_exc(file=sys.stderr)
            return super().send_json(status, value)

    return DesktopHandler


def configure_tls_roots():
    # Frozen OpenSSL can retain a CA path from the build machine (notably on
    # macOS). Keep explicit and OS trust settings; supply bundled public roots
    # only when neither exists on this computer. Windows also loads its native
    # certificate stores through SSLContext.load_default_certs().
    if os.environ.get("SSL_CERT_FILE") or os.environ.get("SSL_CERT_DIR"):
        return
    defaults = ssl.get_default_verify_paths()
    bundled = RESOURCE_ROOT / "certifi" / "cacert.pem"
    if not defaults.cafile and not defaults.capath and bundled.is_file():
        os.environ["SSL_CERT_FILE"] = str(bundled)


def main():
    token, data_dir = read_configuration(sys.stdin.buffer)
    data_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    upload_root = data_dir / "uploads"
    upload_root.mkdir(mode=0o700, exist_ok=True)
    os.environ["MINIPOST_WORKSPACE_FILE"] = str(data_dir / "workspace.json")
    version = json.loads((RESOURCE_ROOT / "package.json").read_text(encoding="utf-8"))["version"]
    configure_tls_roots()

    with tempfile.TemporaryDirectory(prefix="session-", dir=upload_root) as uploads:
        os.environ["MINIPOST_UPLOAD_DIR"] = uploads
        # Import after paths are set; app.py creates the workspace and upload
        # services at import time, shared unchanged with the web/Docker app.
        import app as backend
        from http.server import ThreadingHTTPServer

        class DesktopHTTPServer(ThreadingHTTPServer):
            # Chromium can request the ES module graph as a burst. Keep room
            # for pending loopback connections while handler threads start.
            request_queue_size = 128

        server = DesktopHTTPServer(("127.0.0.1", 0), make_handler(backend.Handler))
        server.desktop_token = token

        def stop_with_parent():
            try:
                while sys.stdin.buffer.read(4096):
                    pass
            finally:
                server.shutdown()

        def stop_on_signal(_number, _frame):
            raise KeyboardInterrupt

        for signum in (signal.SIGINT, signal.SIGTERM):
            signal.signal(signum, stop_on_signal)
        watcher = threading.Thread(target=stop_with_parent, name="desktop-parent", daemon=True)
        try:
            print(json.dumps({"port": server.server_port, "version": version, "app": "MiniPost"}), flush=True)
            watcher.start()
            server.serve_forever(poll_interval=0.1)
        except KeyboardInterrupt:
            pass
        finally:
            backend.UPLOADS.close()
            server.server_close()
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as error:
        # Do not print the configuration or capability on startup failure.
        print(f"MiniPost backend could not start: {type(error).__name__}: {error}", file=sys.stderr, flush=True)
        raise SystemExit(1)
