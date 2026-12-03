"""Local HTTP service for the Slurm resource monitor."""

from collections import defaultdict, deque
from datetime import datetime
from http.client import HTTPConnection, HTTPException
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import mimetypes
import os
from pathlib import Path
import sys
import threading
import time
from urllib.parse import unquote, urlsplit
import webbrowser

from collector import collect_ssh
from mock_data import mock_probe
from parser import HISTORY_FIELDS, cluster_summary, normalize
from settings import parse_options


FRONTEND = Path(__file__).resolve().parent.parent / "frontend"
CONTENT_TYPES = {".html": "text/html", ".css": "text/css", ".js": "text/javascript",
                 ".svg": "image/svg+xml", ".json": "application/json"}


class Monitor:
    def __init__(self, probe, source, interval, recommend_ratio=0.4, custom_tool_patterns=None):
        self.probe = probe
        self.source = source
        self.interval = interval
        self.recommend_ratio = recommend_ratio
        self.custom_tool_patterns = custom_tool_patterns
        self.started = time.monotonic()
        self.last_success = None
        self.condition = threading.Condition()
        self.collecting = False
        self.points = deque(maxlen=120)
        self.current = dict(ok=False, source=source, poll_interval_sec=interval,
                            collected_at=None, collected_epoch_ms=None, collection_duration_ms=0,
                            stale=False, error="正在等待首次采集",
                            cluster_summary=cluster_summary([], defaultdict(int), []),
                            nodes=[], users=[], tasks=[])

    def snapshot(self):
        with self.condition:
            if self.last_success is None and self.collecting:
                self.condition.wait_for(lambda: not self.collecting, timeout=15)
            return dict(self.current)

    def history(self):
        with self.condition:
            if self.last_success is None and self.collecting:
                self.condition.wait_for(lambda: not self.collecting, timeout=15)
            return dict(ok=True, poll_interval_sec=self.interval, points=list(self.points))

    def health(self):
        with self.condition:
            return dict(ok=True, uptime_sec=int(time.monotonic() - self.started),
                        has_snapshot=self.last_success is not None, source=self.source)

    def refresh(self, manual=False):
        with self.condition:
            if self.collecting:
                self.condition.wait_for(lambda: not self.collecting)
                return dict(self.current, refreshed=False)
            if manual and self.last_success is not None and time.monotonic() - self.last_success < 5:
                return dict(self.current, refreshed=False)
            self.collecting = True
        started = time.monotonic()
        try:
            data = normalize(self.probe(), self.recommend_ratio, self.custom_tool_patterns)
            now = datetime.now().astimezone()
            fresh = dict(data, ok=True, source=self.source, poll_interval_sec=self.interval,
                         collected_at=now.isoformat(timespec="seconds"),
                         collected_epoch_ms=int(now.timestamp() * 1000),
                         collection_duration_ms=round((time.monotonic() - started) * 1000),
                         stale=False, error=None)
            point = {key: fresh[key] for key in ("collected_at", "collected_epoch_ms")}
            point.update({key: data["cluster_summary"][key] for key in HISTORY_FIELDS})
        except Exception as exc:
            with self.condition:
                self.current = dict(self.current, stale=self.last_success is not None,
                                    error=str(exc) or type(exc).__name__)
                return dict(self.current, refreshed=False)
        else:
            with self.condition:
                self.current = fresh
                self.last_success = time.monotonic()
                self.points.append(point)
                return dict(fresh, refreshed=True)
        finally:
            with self.condition:
                self.collecting = False
                self.condition.notify_all()

    def run(self, stop):
        while not stop.is_set():
            started = time.monotonic()
            self.refresh()
            stop.wait(max(0, self.interval - (time.monotonic() - started)))


class ClientLeases:
    grace_sec = 4.0
    lease_ttl_sec = 150.0
    startup_idle_sec = 90.0

    def __init__(self, auto_shutdown, clock=time.monotonic):
        self.auto_shutdown = auto_shutdown
        self.clock = clock
        self.started = clock()
        self.lock = threading.Lock()
        self.clients = {}
        self.has_seen_client = False
        self.empty_since = None
        self.last_page_at = None

    def _expire(self, now):
        expired = [key for key, seen in self.clients.items() if now - seen >= self.lease_ttl_sec]
        for key in expired:
            del self.clients[key]

    def heartbeat(self, client_id):
        with self.lock:
            now = self.clock()
            self._expire(now)
            self.clients[client_id] = now
            self.has_seen_client = True
            self.empty_since = self.last_page_at = None
            return len(self.clients)

    def leave(self, client_id):
        with self.lock:
            now = self.clock()
            self._expire(now)
            self.clients.pop(client_id, None)
            if self.auto_shutdown and not self.clients and self.empty_since is None:
                self.empty_since = now
            return len(self.clients)

    def page_requested(self):
        with self.lock:
            now = self.clock()
            self._expire(now)
            if not self.clients:
                # Allow a newly loaded page time to register its first heartbeat.
                self.last_page_at = now
                self.empty_since = None

    def shutdown_due(self):
        with self.lock:
            now = self.clock()
            self._expire(now)
            if not self.auto_shutdown or self.clients:
                return False
            if self.empty_since is not None:
                return now - self.empty_since >= self.grace_sec
            if self.last_page_at is not None:
                return now - self.last_page_at >= self.lease_ttl_sec
            return self.has_seen_client or now - self.started >= self.startup_idle_sec

    def watch(self, stop, shutdown):
        while not stop.wait(0.2):
            if self.shutdown_due():
                shutdown()
                return


class Handler(BaseHTTPRequestHandler):
    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        super().end_headers()

    def reply(self, status, body, content_type):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def json_reply(self, obj, status=200):
        self.reply(status, json.dumps(obj, ensure_ascii=False, allow_nan=False).encode("utf-8"),
                   "application/json; charset=utf-8")

    def do_OPTIONS(self):
        self.send_response(204)
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_POST(self):
        route = urlsplit(self.path).path
        if route in ("/api/heartbeat", "/api/client_leave"):
            self.update_client(route)
        elif route == "/api/refresh":
            self.json_reply(self.server.monitor.refresh(manual=True))
        elif route == "/api/shutdown" and self.client_address[0] in ("127.0.0.1", "::1"):
            self.json_reply(dict(ok=True, stopping=True))
            threading.Thread(target=self.server.shutdown, daemon=True).start()
        else:
            self.json_reply(dict(ok=False, error="接口不存在"), 404)

    def update_client(self, route):
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if length > 4096:
                self.json_reply(dict(ok=False, error="请求体超过 4096 字节"), 413)
                return
            if length <= 0:
                raise ValueError()
            body = self.rfile.read(length)
            if len(body) != length:
                raise ValueError()
            data = json.loads(body.decode("utf-8"))
            client_id = data.get("client_id") if isinstance(data, dict) else None
            if not isinstance(client_id, str) or not client_id.strip() or len(client_id) > 128:
                raise ValueError()
        except (ValueError, RecursionError):
            self.json_reply(dict(ok=False, error="请提供含有效 client_id 的 UTF-8 JSON 对象"), 400)
            return
        leases = self.server.leases
        count = leases.heartbeat(client_id) if route == "/api/heartbeat" else leases.leave(client_id)
        self.json_reply(dict(ok=True, active_clients=count))

    def do_GET(self):
        path = unquote(urlsplit(self.path).path)
        if path in ("/", "/index.html"):
            self.server.leases.page_requested()
        monitor = self.server.monitor
        routes = {"/api/snapshot": monitor.snapshot, "/api/history": monitor.history,
                  "/api/health": monitor.health}
        if path in routes:
            self.json_reply(routes[path]())
        elif path.startswith("/api/"):
            self.json_reply(dict(ok=False, error="接口不存在"), 404)
        else:
            self.serve_file(path)

    def serve_file(self, path):
        root = self.server.frontend
        try:
            if not path.startswith("/") or any(c in path for c in ("\\", ":", "\0")):
                raise ValueError()
            target = (root / (path[1:] or "index.html")).resolve()
            target.relative_to(root)
        except (ValueError, OSError, RuntimeError):
            self.json_reply(dict(ok=False, error="路径无效"), 403)
            return
        try:
            body = target.read_bytes() if target.is_file() else None
        except OSError:
            body = None
        if body is None:
            if path in ("/", "/index.html") and not target.exists():
                html = ('<!doctype html><html lang="zh-CN"><meta charset="utf-8">'
                        '<title>Slurm 资源监控</title><h1>监控服务已启动</h1>'
                        '<p>前端页面尚未就绪。可先查看<a href="/api/snapshot">资源快照</a>。</p></html>')
                self.reply(200, html.encode("utf-8"), "text/html; charset=utf-8")
            else:
                self.json_reply(dict(ok=False, error="文件不存在"), 404)
            return
        suffix = target.suffix.lower()
        content_type = (CONTENT_TYPES[suffix] + "; charset=utf-8" if suffix in CONTENT_TYPES else
                        mimetypes.guess_type(target.name)[0] or "application/octet-stream")
        self.reply(200, body, content_type)


def create_server(address, monitor, frontend=FRONTEND, auto_shutdown=False):
    server = ThreadingHTTPServer(address, Handler)
    server.monitor = monitor
    server.leases = ClientLeases(auto_shutdown)
    server.frontend = frontend.resolve()
    return server


def running_monitor(host, port, source):
    conn = HTTPConnection(host, port, timeout=1)
    try:
        conn.request("GET", "/api/health")
        response = conn.getresponse()
        if response.status == 200:
            data = json.loads(response.read(4096))
            return isinstance(data, dict) and data.get("ok") and data.get("source") == source
    except (ValueError, OSError, HTTPException):
        pass
    finally:
        conn.close()
    return False


def main():
    if sys.stdout is None:
        sys.stdout = open(os.devnull, "w", encoding="utf-8")
    if sys.stderr is None:
        sys.stderr = open(os.devnull, "w", encoding="utf-8")
    args = parse_options()
    source = "mock" if args.mock else "ssh:" + args.ssh_target
    probe = mock_probe if args.mock else lambda: collect_ssh(args.ssh_target)
    monitor = Monitor(probe, source, args.interval, args.recommend_ratio, args.custom_tool_patterns)
    if args.once:
        monitor.refresh()
        snapshot = monitor.snapshot()
        sys.stdout.buffer.write((json.dumps(snapshot, ensure_ascii=False, indent=2) + "\n").encode("utf-8"))
        return 0 if snapshot["ok"] else 1
    browser_host = "127.0.0.1" if args.host == "0.0.0.0" else args.host
    if args.launcher and args.port and running_monitor(browser_host, args.port, source):
        url = f"http://{browser_host}:{args.port}/"
        print(f"监控服务已在运行 {url}", flush=True)
        if args.open_browser:
            webbrowser.open(url)
        return 0
    with create_server((args.host, args.port), monitor, auto_shutdown=args.auto_shutdown) as server:
        stop = threading.Event()
        worker = threading.Thread(target=monitor.run, args=(stop,), daemon=True)
        worker.start()
        if args.auto_shutdown:
            threading.Thread(target=server.leases.watch, args=(stop, server.shutdown), daemon=True).start()
        url = f"http://{browser_host}:{server.server_port}/"
        print(f"Slurm Server Monitor  {url}  ({source})", flush=True)
        if args.open_browser:
            webbrowser.open(url)
        try:
            server.serve_forever(poll_interval=0.1)
        except KeyboardInterrupt:
            pass
        finally:
            stop.set()
    return 0


if __name__ == "__main__":
    sys.exit(main())
