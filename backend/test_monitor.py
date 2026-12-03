import http.client
import io
import json
from contextlib import redirect_stderr
from pathlib import Path
from tempfile import TemporaryDirectory
import threading
import unittest
from unittest.mock import Mock, patch

from collector import BEGIN, END, collect_ssh, unpack
from mock_data import mock_probe
from parser import HISTORY_FIELDS, describe, duration, fields, memory_mb, normalize, slurm_tasks
from server import ClientLeases, Monitor, create_server
from settings import parse_options


class ParserTests(unittest.TestCase):
    def test_ssh_framing(self):
        payload = '{"nodes":"Slurm"}'
        noisy = f'Welcome to Linux cluster login node\r\nSession ready\n{BEGIN}\n{payload}\n{END}\nbye'
        self.assertEqual(unpack(noisy), {"nodes": "Slurm"})
        for bad in (payload, f"{BEGIN}\n{payload}", f"{BEGIN}\nBAD\n{END}"):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                unpack(bad)
        with self.assertRaisesRegex(RuntimeError, "squeue"):
            unpack(f'{BEGIN}\n{{"probe_error": "squeue timed out"}}\n{END}')

    @patch("collector.subprocess.run")
    def test_noninteractive_ssh(self, run):
        import subprocess
        run.return_value = Mock(returncode=0, stdout=f"{BEGIN}\n{{}}\n{END}")
        self.assertEqual(collect_ssh("my-cluster"), {})
        args, kwargs = run.call_args
        self.assertEqual(args[0][:-1], ["ssh", "-n", "-o", "BatchMode=yes", "-o",
                                        "ConnectTimeout=8", "my-cluster"])
        self.assertEqual(kwargs["stdin"], subprocess.DEVNULL)
        run.side_effect = subprocess.TimeoutExpired("ssh", 45)
        with self.assertRaisesRegex(RuntimeError, "45 秒"):
            collect_ssh("my-cluster")

    def test_slurm_strings(self):
        line = ("JobId=101 Command=/usr/bin/simv +UVM_TESTNAME=smoke seed=fast -l log "
                "WorkDir=/project/with spaces Comment=testing large core Reason=job dependency")
        row = fields(line)
        self.assertEqual(row["Command"], "/usr/bin/simv +UVM_TESTNAME=smoke seed=fast -l log")
        self.assertEqual(row["WorkDir"], "/project/with spaces")
        self.assertEqual(row["Comment"], "testing large core")
        self.assertEqual(row["Reason"], "job dependency")

    def test_elapsed(self):
        for value in ("INVALID", "Unknown", ""):
            self.assertEqual(duration(value), (0, "00:00:00"))
        self.assertEqual(duration("2-01:02:03"), (176523, "49:02:03"))
        self.assertEqual(duration("12:30"), (750, "00:12:30"))

    def test_memory(self):
        for value, expected in (("1024K", 1), ("1M", 1), ("1.5G", 1536), ("1T", 1048576)):
            self.assertEqual(memory_mb(value), expected)
        self.assertIsNone(memory_mb("Unknown"))
        raw = mock_probe()
        raw["jobs"] = raw["jobs"].replace("mem=32G", "mem=1M").replace("02:12:34", "INVALID")
        raw["jobs"] = raw["jobs"].replace("TRES=cpu=8,mem=16G,node=1", "MinMemoryNode=16G")
        raw["rss"] = "81001.batch|0.5G|0.1G|\n81001.0|800M|700M|"
        one, two, pending = slurm_tasks(raw)
        self.assertEqual((one["elapsed_sec"], one["elapsed_str"]), (0, "00:00:00"))
        self.assertEqual(one["mem_mb"], 1)
        self.assertEqual(one["mem_rss_mb"], 800)
        self.assertTrue(one["mem_is_default_min"])
        self.assertIn("RSS", one["mem_label"])
        self.assertEqual(two["mem_label"], "16.0 GB (申请)")
        self.assertEqual(pending["mem_label"], "未限额 (默认1M)")
        self.assertIsNone(pending["start_time"])
        raw_null = dict(raw, queue="9001\n", jobs=(
            "JobId=9001 JobName=sim-worker UserId=alice(1001) JobState=RUNNING "
            "Reason=None NodeList=compute-1 Partition=compute NumCPUs=4 TRES=cpu=4,mem=1M "
            "RunTime=00:10:00 TimeLimit=N/A StartTime=Unknown Command=(null) WorkDir=(null)"
        ))
        (null_job,) = slurm_tasks(raw_null)
        self.assertEqual(null_job["command"], "")
        self.assertEqual(null_job["work_dir"], "")
        self.assertEqual(null_job["time_limit_str"], "")
        self.assertIsNone(null_job["start_time"])

    def test_states_and_queue_membership(self):
        states = ["RUNNING", "PENDING", "COMPLETING", "CONFIGURING", "SUSPENDED",
                  "COMPLETED", "TIMEOUT", "FAILED", "CANCELLED", "STOPPED", "RUNNING"]
        raw = mock_probe()
        raw.update(ps="", queue="\n".join(str(i) for i in range(10)), jobs="\n".join(
            f"JobId={i} JobState={state} UserId=bob(1002) NumCPUs=4 TRES=cpu=4,mem=2G"
            for i, state in enumerate(states)))
        data = normalize(raw)
        (user,) = data["users"]
        self.assertEqual(len(data["tasks"]), 5)
        self.assertEqual(data["tasks"][0]["state"], "RUNNING")
        self.assertEqual(data["tasks"][-1]["state"], "PENDING")
        self.assertEqual(user["user"], "bob")
        self.assertEqual(user["slurm_alloc_cores"], 12)
        self.assertEqual(user["slurm_mem_alloc_mb"], 6144)
        self.assertEqual(user["slurm_running_count"], 3)
        self.assertEqual(user["slurm_pending_count"], 1)

    def test_login_aggregation(self):
        raw = mock_probe()
        raw.update(exclude_pids=[96, 97, 98], ps=(
            "bob 10 45.0 1.0 3145728 10 R vcs1 vcs1 -top core_top\n"
            "bob 11 4.0 0.0 1024 3 S sleep sleep 10\n"
            "eda 12 0.0 0.1 104448 120 S simv simv +UVM_TESTNAME=smoke\n"
            "quiet 13 0.0 0.0 100 30 S sleep sleep 10\n"
            "memonly 14 0.0 1.0 262144 3 S editor editor\n"
            "busy 15 50.0 0.0 1000 30 R python3 python3 /demo/run.py\n"
            "root 95 90.0 12.0 900000 50 R systemd systemd\n"
            "bob 96 89.0 0.0 50000 1 R ps ps -eo ...\n"
            "bob 97 99.0 0.0 50000 1 R python3 python3 -c probe\n"
            "bob 98 99.0 0.0 50000 1 R bash bash -lc probe"))
        data = normalize(raw)
        by_name = {u["user"]: u for u in data["users"]}
        bob = by_name["bob"]
        self.assertEqual(bob["login_proc_count"], 2)
        self.assertEqual(bob["login_cpu_cores"], 0.49)
        self.assertEqual(bob["total_cores"], 8.49)
        self.assertEqual(bob["login_rss_mb"], round((3145728 + 1024) / 1024, 1))
        self.assertTrue(all(by_name[u]["has_login_heavy_load"] for u in ("bob", "eda", "busy")))
        self.assertNotIn("quiet", by_name)
        self.assertNotIn("root", by_name)
        tasks = {t["pid"]: t for t in data["tasks"] if t["source"] == "login"}
        self.assertEqual(set(tasks), {10, 12, 14, 15})
        self.assertEqual(tasks[10]["mem_label"], "3.00 GB (RSS)")
        self.assertEqual(tasks[10]["summary"], "core_top")
        self.assertEqual(data["cluster_summary"]["login_cpu_used_cores"], 0.99)
        login = data["nodes"][-1]
        self.assertEqual(login["mem_used_or_alloc_mb"], login["mem_total_mb"] - login["mem_available_or_unalloc_mb"])

    def test_multiple_nodes_and_tools(self):
        raw = mock_probe()
        raw["nodes"] += "\nNodeName=compute-2 CPUTot=16 CPUAlloc=8 CPULoad=2.0 RealMemory=65536 AllocMem=42"
        data = normalize(raw)
        summary = data["cluster_summary"]
        self.assertEqual(summary["compute_cpu_total"], 80)
        self.assertEqual(summary["compute_cpu_free"], 48)
        self.assertEqual(summary["recommended_job_cores"], 19)
        self.assertEqual(summary["compute_mem_alloc_mb"], 49194)
        for command, expected, detail in (
            ("dc_shell -f /abc/run.tcl", "DC 综合", "run.tcl"),
            ("simv +UVM_TESTNAME=core_smoke", "VCS 仿真", "core_smoke"),
            ("+UVM_TESTNAME=axi_reset", "VCS 仿真", "axi_reset"),
            ("node wrapper.js +UVM_TESTNAME=axi_reset", "VCS 仿真", "axi_reset"),
            ("vcs -top foo", "VCS 编译", "foo"),
            ("/bin/vcs -o simv -top core_top", "VCS 编译", "core_top"),
            ("verdi -dbdir simv.daidir", "Verdi 波形", "proj"),
            ("sg_shell", "SpyGlass Lint", "proj"), ("pt_shell", "PrimeTime", "proj"),
            ("primetime", "PrimeTime", "proj"),
            ("verdi", "Verdi 波形", "proj"), ("node", "VS Code / 工具", "proj"),
            ("bash run.sh", "Python / 脚本", "run.sh"), ("editor", "其他任务", "proj"),
        ):
            with self.subTest(command=command):
                self.assertEqual(describe("", command, "/proj"), (expected, detail))

    def test_custom_tools_override_with_literal_word_boundaries(self):
        raw = mock_probe()
        raw["jobs"] = raw["jobs"].replace("vcs_compile", "my.runner")
        raw["ps"] = raw["ps"].replace("vcs1 -top", "vcs1 /tools/MY.RUNNER -top")
        custom = {"VCS 仿真": ["my.runner", "tool++"]}
        monitor = Monitor(lambda: raw, "mock", 30, recommend_ratio=0.25,
                          custom_tool_patterns=custom)
        data = monitor.refresh()
        tasks = {row["id"]: row for row in data["tasks"]}
        self.assertEqual(tasks["slurm-81003"]["tool_category"], "VCS 仿真")
        self.assertEqual(tasks["login-3001"]["tool_category"], "VCS 仿真")
        self.assertEqual(data["cluster_summary"]["recommended_job_cores"], 10)
        for name, expected in (("myXrunner", "Python / 脚本"), ("my.runner_extra", "Python / 脚本"),
                               ("other_my.runner", "Python / 脚本"), ("tool++", "VCS 仿真")):
            with self.subTest(name=name):
                sample = dict(raw, jobs=raw["jobs"].replace("my.runner", name))
                task = next(t for t in normalize(sample, custom_tool_patterns=custom)["tasks"]
                            if t["job_id"] == "81003")
                self.assertEqual(task["tool_category"], expected)


class ConfigTests(unittest.TestCase):
    def test_auto_shutdown_options(self):
        for flags, expected in (([], False), (["--launcher"], True), (["--auto-shutdown"], True),
                                (["--launcher", "--no-auto-shutdown"], False)):
            with self.subTest(flags=flags):
                args = parse_options(["--mock"] + flags, self.path)
                self.assertEqual(args.auto_shutdown, expected)

    def setUp(self):
        directory = TemporaryDirectory(dir=Path(__file__).parent)
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name) / "config.local.json"

    def test_config_and_cli_precedence(self):
        config = dict(ssh_target="dev@login", host="localhost", port=9900, interval=12,
                      recommend_ratio=0.75, custom_tool_patterns={"仿真": ["worker"]})
        self.path.write_text(json.dumps(config), encoding="utf-8-sig")
        args = parse_options([], self.path)
        self.assertEqual({key: getattr(args, key) for key in config}, config)
        args = parse_options(["--ssh-target", "other", "--host", "127.0.0.1", "--port", "8000",
                              "--interval", "1", "--recommend-ratio", "0"], self.path)
        self.assertEqual((args.ssh_target, args.host, args.port, args.interval, args.recommend_ratio),
                         ("other", "127.0.0.1", 8000, 1, 0))
        self.assertEqual(args.custom_tool_patterns, config["custom_tool_patterns"])

    def test_missing_placeholder_and_noninteractive(self):
        for config in ({}, {"ssh_target": " "}, {"ssh_target": "your-ssh-alias-or-user@host"},
                       {"ssh_target": "-bad"}):
            self.path.write_text(json.dumps(config), encoding="utf-8")
            with self.subTest(config=config), patch("sys.stdin", io.StringIO()), redirect_stderr(io.StringIO()) as err:
                with self.assertRaises(SystemExit) as status:
                    parse_options(["--launcher"], self.path)
                self.assertEqual(status.exception.code, 2)
                self.assertIn("--ssh-target", err.getvalue())
                self.assertIn("config.local.json", err.getvalue())
            self.assertTrue(parse_options(["--mock"], self.path).mock)

    def test_interactive_setup_preserves_settings(self):
        self.path.write_text('{"interval": 9}', encoding="utf-8")
        with patch("sys.stdin") as terminal, redirect_stderr(io.StringIO()):
            terminal.isatty.return_value = True
            terminal.readline.return_value = ""
            with self.assertRaises(SystemExit) as status:
                parse_options(["--launcher"], self.path)
            self.assertEqual(status.exception.code, 2)
            terminal.readline.return_value = "\n"
            self.assertTrue(parse_options(["--launcher"], self.path).mock)
            self.assertEqual(json.loads(self.path.read_bytes()), {"interval": 9})
            terminal.readline.return_value = "user@login\n"
            args = parse_options(["--launcher", "--interval", "10"], self.path)
            self.assertEqual((args.ssh_target, args.interval), ("user@login", 10))
            args = parse_options(["--launcher"], self.path)
            self.assertEqual((args.ssh_target, args.interval), ("user@login", 9))
            self.assertEqual(terminal.readline.call_count, 3)
        self.assertEqual(json.loads(self.path.read_bytes().decode("utf-8"))["ssh_target"], "user@login")

    def test_validation_and_malformed_file(self):
        self.path.write_text("[", encoding="utf-8")
        with redirect_stderr(io.StringIO()) as err:
            args = parse_options(["--mock"], self.path)
            self.assertIn("config.local.json", err.getvalue())
            self.assertEqual((args.port, args.recommend_ratio), (8765, 0.4))
        for config in ({"interval": False}, {"recommend_ratio": 2}, {"port": "9000"},
                       {"custom_tool_patterns": []}, {"custom_tool_patterns": {"仿真": "sim"}}):
            self.path.write_text(json.dumps(config), encoding="utf-8")
            with self.subTest(config=config), redirect_stderr(io.StringIO()), self.assertRaises(SystemExit) as status:
                parse_options(["--mock"], self.path)
            self.assertEqual(status.exception.code, 2)

class CacheTests(unittest.TestCase):
    def test_recovery_stale_and_ring_limit(self):
        probe = Mock(side_effect=RuntimeError("连接断开"))
        monitor = Monitor(probe, "test", 30)
        first = monitor.refresh()
        self.assertFalse(first["ok"])
        self.assertEqual(first["tasks"], [])
        self.assertEqual(first["error"], "连接断开")
        probe.side_effect = None
        probe.return_value = mock_probe()
        for _ in range(121):
            fresh = monitor.refresh()
        probe.side_effect = RuntimeError("SSH 超时")
        stale = monitor.refresh()
        self.assertTrue(stale["ok"] and stale["stale"])
        self.assertEqual(stale["collected_epoch_ms"], fresh["collected_epoch_ms"])
        self.assertEqual(stale["tasks"], fresh["tasks"])
        self.assertEqual(stale["error"], "SSH 超时")
        self.assertEqual(len(monitor.history()["points"]), 120)
        probe.side_effect = None
        self.assertFalse(monitor.refresh()["stale"])
        self.assertIsNone(monitor.snapshot()["error"])

    def test_overlapping_refresh(self):
        started, release = threading.Event(), threading.Event()

        def probe():
            started.set()
            release.wait(timeout=3)
            return mock_probe()

        monitor = Monitor(Mock(side_effect=probe), "mock", 30)
        results = []
        workers = [threading.Thread(target=lambda: results.append(monitor.refresh(manual=True)))
                   for _ in range(2)]
        workers[0].start()
        self.assertTrue(started.wait(timeout=2))
        workers[1].start()
        release.set()
        for thread in workers:
            thread.join(timeout=3)
        self.assertEqual(sorted(r["refreshed"] for r in results), [False, True])
        monitor.probe.assert_called_once()


class LeaseTests(unittest.TestCase):
    def setUp(self):
        self.clock = Mock(return_value=0.0)
        self.leases = ClientLeases(True, self.clock)

    def test_only_last_leave_starts_grace(self):
        self.assertEqual(self.leases.heartbeat("tab-1"), 1)
        self.assertEqual(self.leases.heartbeat("tab-2"), 2)
        self.assertEqual(self.leases.leave("tab-1"), 1)
        self.clock.return_value = 60.0
        self.assertFalse(self.leases.shutdown_due())
        self.assertEqual(self.leases.leave("tab-2"), 0)
        self.clock.return_value = 63.99
        self.assertFalse(self.leases.shutdown_due())
        self.clock.return_value = 64.0
        self.assertTrue(self.leases.shutdown_due())

    def test_refresh_cancels_grace(self):
        self.leases.heartbeat("tab-1")
        self.leases.leave("tab-1")
        self.clock.return_value = 3.9
        self.leases.heartbeat("tab-2")
        self.clock.return_value = 5.0
        self.assertFalse(self.leases.shutdown_due())
        self.assertEqual(self.leases.heartbeat("tab-2"), 1)

    def test_background_throttling_and_crash(self):
        self.leases.heartbeat("tab-1")
        self.clock.return_value = 60.0
        self.assertEqual(self.leases.heartbeat("tab-2"), 2)
        self.clock.return_value = 209.99
        self.assertFalse(self.leases.shutdown_due())
        self.clock.return_value = 210.0
        self.assertTrue(self.leases.shutdown_due())

    def test_idle_start_and_page_before_first_heartbeat(self):
        self.clock.return_value = 89.99
        self.assertFalse(self.leases.shutdown_due())
        self.clock.return_value = 90.0
        self.assertTrue(self.leases.shutdown_due())
        self.leases.page_requested()
        self.clock.return_value = 239.99
        self.assertFalse(self.leases.shutdown_due())
        self.clock.return_value = 240.0
        self.assertTrue(self.leases.shutdown_due())


class HTTPTests(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory(dir=Path(__file__).parent)
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.monitor = Monitor(mock_probe, "mock", 30)
        self.httpd = create_server(("127.0.0.1", 0), self.monitor, self.root)
        thread = threading.Thread(target=self.httpd.serve_forever, kwargs={"poll_interval": 0.02})
        thread.start()
        self.addCleanup(self.httpd.server_close)
        self.addCleanup(thread.join)
        self.addCleanup(self.httpd.shutdown)

    def request(self, method, path, body=None, headers=None):
        conn = http.client.HTTPConnection("127.0.0.1", self.httpd.server_port, timeout=3)
        try:
            conn.request(method, path, body=body, headers=headers or {})
            response = conn.getresponse()
            body = response.read()
            self.assertEqual(response.getheader("Cache-Control"), "no-store")
            self.assertEqual(response.getheader("Access-Control-Allow-Origin"), "*")
            mime = response.getheader("Content-Type") or ""
            return response.status, mime, json.loads(body) if "application/json" in mime else body
        finally:
            conn.close()

    def test_beacon_requests(self):
        for route, client_id, expected in (("heartbeat", "tab-1", 1), ("heartbeat", "tab-2", 2),
                                           ("client_leave", "tab-1", 1), ("client_leave", "tab-2", 0)):
            path = "/api/" + route
            self.assertEqual(self.request("OPTIONS", path)[0], 204)
            body = json.dumps({"client_id": client_id}).encode()
            status, _, result = self.request("POST", path, body, {"Content-Type": "text/plain"})
            self.assertEqual((status, result), (200, {"ok": True, "active_clients": expected}))

    def test_invalid_lease_requests(self):
        for body in (b"", b"\xff", b"[", b"[]", b"{}", b'{"client_id":0}', b'{"client_id":" "}',
                     json.dumps({"client_id": "a" * 129}).encode()):
            with self.subTest(body=body):
                self.assertEqual(self.request("POST", "/api/heartbeat", body)[0], 400)
        self.assertEqual(self.request("POST", "/api/client_leave", b"x" * 4097)[0], 413)

    def test_api(self):
        self.assertFalse(self.request("GET", "/api/health")[2]["has_snapshot"])
        self.assertFalse(self.request("GET", "/api/snapshot")[2]["ok"])
        self.assertEqual(self.request("OPTIONS", "/api/refresh")[0], 204)
        status, _, refreshed = self.request("POST", "/api/refresh")
        self.assertEqual(status, 200)
        self.assertTrue(refreshed["refreshed"])
        self.assertFalse(self.request("POST", "/api/refresh")[2]["refreshed"])
        snap = self.request("GET", "/api/snapshot")[2]
        self.assertNotIn("refreshed", snap)
        self.assertEqual(snap["tasks"], refreshed["tasks"])
        self.assertTrue(self.request("GET", "/api/health")[2]["has_snapshot"])
        (point,) = self.request("GET", "/api/history")[2]["points"]
        self.assertEqual(set(point), set(HISTORY_FIELDS) | {"collected_at", "collected_epoch_ms"})
        self.assertEqual(self.request("GET", "/api/unknown")[0], 404)

    def test_http_failure(self):
        self.monitor.probe = Mock(side_effect=RuntimeError("SSH 断开"))
        status, _, data = self.request("POST", "/api/refresh")
        self.assertEqual(status, 200)
        self.assertEqual(data["error"], "SSH 断开")
        self.assertFalse(data["ok"])
        self.assertEqual(data["users"], [])

    def test_static_and_traversal(self):
        self.assertIn("前端页面尚未就绪", self.request("GET", "/")[2].decode("utf-8"))
        (self.root / "index.html").write_text("测试", encoding="utf-8")
        for extension, mime in (("css", "text/css"), ("js", "text/javascript"),
                                ("svg", "image/svg+xml"), ("json", "application/json")):
            (self.root / ("asset." + extension)).write_text("{}", encoding="utf-8")
            self.assertEqual(self.request("GET", "/asset." + extension)[1], mime + "; charset=utf-8")
        self.assertEqual(self.request("GET", "/?v=1")[2].decode("utf-8"), "测试")
        for path in ("/%2e%2e/server.py", "/%5c..%5cserver.py", "/C%3a/Windows/win.ini"):
            self.assertEqual(self.request("GET", path)[0], 403)
        self.assertEqual(self.request("GET", "/missing.css")[0], 404)


if __name__ == "__main__":
    unittest.main()
