"""Run the remote probe without opening an interactive SSH session."""

import base64
import json
from pathlib import Path
import re
import subprocess


BEGIN = "===SERVER_MONITOR_BEGIN==="
END = "===SERVER_MONITOR_END==="


def unpack(output):
    lines = output.splitlines()
    try:
        begin = lines.index(BEGIN)
        end = lines.index(END, begin + 1)
        raw = json.loads("\n".join(lines[begin + 1:end]))
    except (ValueError, TypeError) as exc:
        raise ValueError("SSH 采集结果缺少有效的标记或 JSON") from exc
    if not isinstance(raw, dict):
        raise ValueError("SSH 采集结果格式错误")
    if "probe_error" in raw:
        raise RuntimeError(raw["probe_error"])
    return raw


def valid_target(target):
    return (isinstance(target, str) and target != "your-ssh-alias-or-user@host"
            and re.fullmatch(r"[A-Za-z0-9_][A-Za-z0-9_.@:-]*", target) is not None)


def collect_ssh(target):
    if not valid_target(target):
        raise ValueError("SSH 目标别名无效")
    script = Path(__file__).with_name("remote_probe.py").read_bytes()
    encoded = base64.b64encode(script).decode("ascii")
    command = ("""bash -lc 'python3 -c "import base64; """
               + r'exec(base64.b64decode(\"' + encoded + r'\").decode())' + "\"'")
    try:
        result = subprocess.run(
            ["ssh", "-n", "-o", "BatchMode=yes", "-o", "ConnectTimeout=8", target, command],
            stdin=subprocess.DEVNULL, capture_output=True, timeout=45,
            encoding="utf-8", errors="replace",
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
    except subprocess.TimeoutExpired as exc:
        raise RuntimeError("SSH 采集超时（45 秒）") from exc
    if result.returncode:
        detail = result.stderr.strip().replace(encoded, "[probe]")[-500:]
        raise RuntimeError(f"SSH 退出码 {result.returncode}，{detail or '连接中断'}")
    return unpack(result.stdout)
