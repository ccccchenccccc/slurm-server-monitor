"""Local configuration shared by both desktop launchers and the CLI."""

import argparse
import json
import os
from pathlib import Path
import sys
from tempfile import NamedTemporaryFile

from collector import valid_target
from parser import compile_custom_patterns


CONFIG_PATH = Path(__file__).resolve().parent.parent / "config.local.json"
DEFAULTS = dict(host="127.0.0.1", port=8765, interval=30, recommend_ratio=0.4,
                ssh_target="", custom_tool_patterns={})
TARGET_HINT = "请用 --ssh-target <alias> 指定服务器，或在 config.local.json 中填写有效的 ssh_target。"


def read_local(path):
    try:
        value = json.loads(path.read_text(encoding="utf-8-sig"))
        if not isinstance(value, dict):
            raise ValueError("顶层必须是 JSON 对象")
        return value
    except FileNotFoundError:
        return {}
    except ValueError as exc:
        print(f"忽略无效的 {path.name}（{exc}）。首次设置会重新生成配置文件。", file=sys.stderr)
        return {}


def prompt_target(path, local):
    print("首次使用请输入服务器 SSH 别名或 user@host（直接回车将进入离线演示模式）：",
          end="", flush=True, file=sys.stderr)
    answer = sys.stdin.readline()
    if not answer:
        raise ValueError(TARGET_HINT)
    target = answer.strip()
    if not target:
        return ""
    if not valid_target(target):
        raise ValueError(TARGET_HINT)
    settings = dict(DEFAULTS, **local)
    settings["ssh_target"] = target
    tmp = NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent,
                             prefix=".config.local.", suffix=".tmp", delete=False)
    temp_path = Path(tmp.name)
    try:
        with tmp:
            json.dump(settings, tmp, ensure_ascii=False, indent=2)
            tmp.write("\n")
        os.replace(temp_path, path)
    finally:
        if temp_path.exists():
            temp_path.unlink()
    return target


def parse_options(argv=None, path=CONFIG_PATH):
    parser = argparse.ArgumentParser(description="Slurm 服务器资源监控")
    parser.add_argument("--host")
    parser.add_argument("--port", type=int)
    parser.add_argument("--interval", type=int)
    parser.add_argument("--ssh-target")
    parser.add_argument("--recommend-ratio", type=float)
    parser.add_argument("--mock", action="store_true")
    parser.add_argument("--once", action="store_true")
    parser.add_argument("--launcher", action="store_true", help=argparse.SUPPRESS)
    shutdown = parser.add_mutually_exclusive_group()
    shutdown.add_argument("--auto-shutdown", dest="auto_shutdown", action="store_true",
                          help="关闭全部监控标签页后自动退出")
    shutdown.add_argument("--no-auto-shutdown", dest="auto_shutdown", action="store_false",
                          help="关闭标签页后继续运行")
    parser.set_defaults(auto_shutdown=None)
    parser.add_argument("--open-browser", action="store_true", help="服务启动后打开浏览器")
    args = parser.parse_args(argv)
    if args.auto_shutdown is None:
        args.auto_shutdown = args.launcher
    explicit_target = args.ssh_target is not None
    try:
        local = read_local(path)
        for key, default in DEFAULTS.items():
            if getattr(args, key, None) is None:
                setattr(args, key, local.get(key, default))
        if not isinstance(args.host, str) or not args.host.strip():
            raise ValueError("host 必须是非空的监听地址")
        if type(args.port) is not int or not 0 <= args.port <= 65535:
            raise ValueError("port 必须是 0 到 65535 之间的整数")
        if type(args.interval) is not int or args.interval < 1:
            raise ValueError("interval 必须是正整数秒数")
        if type(args.recommend_ratio) not in (int, float) or not 0 <= args.recommend_ratio <= 1:
            raise ValueError("recommend_ratio 必须是 0 到 1 之间的数字")
        compile_custom_patterns(args.custom_tool_patterns)
        if isinstance(args.ssh_target, str):
            args.ssh_target = args.ssh_target.strip()
        if not args.mock and not valid_target(args.ssh_target):
            if args.launcher and not explicit_target and sys.stdin.isatty():
                args.ssh_target = prompt_target(path, local)
                args.mock = not args.ssh_target
            else:
                raise ValueError(TARGET_HINT)
    except (OSError, ValueError) as exc:
        if args.once:
            sys.stdout.buffer.write((json.dumps(dict(ok=False, error=str(exc)), ensure_ascii=False)
                                     + "\n").encode("utf-8"))
            parser.exit(2)
        parser.error(str(exc))
    return args
