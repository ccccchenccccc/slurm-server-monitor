"""Normalize Slurm and Linux observations into dashboard records."""

from collections import Counter, defaultdict
import math
from pathlib import PurePosixPath
import re


ACTIVE = {"RUNNING", "PENDING", "COMPLETING", "CONFIGURING", "SUSPENDED"}
ALLOCATED = {"RUNNING", "COMPLETING", "SUSPENDED"}
SYSTEM_USERS = set("root slurm munge dbus polkitd chrony postfix rpc rpcuser systemd+ "
                   "sshd abrt ntp libstoragemgmt rtkit gdm avahi colord".split())
EDA = set("simv vcs vcs1 dc_shell dc_shell-xg-t sg_shell spyglass verdi pt_shell "
          "iverilog vvp verilator_bin".split())
FIELD = re.compile(r"(?:^|\s)([A-Z][A-Za-z0-9_/:.-]*)=")
NULLS = {"", "(null)", "N/A", "None", "Unknown"}
HISTORY_FIELDS = (
    "compute_cpu_alloc", "compute_cpu_total", "compute_cpu_load", "compute_mem_alloc_mb",
    "compute_mem_total_mb", "login_cpu_load_1m", "login_cpu_used_cores", "login_cpu_total",
    "login_mem_used_mb", "login_mem_total_mb", "slurm_running_jobs", "slurm_pending_jobs",
)


def fields(line):
    # Slurm fields start with capitals. Keep spaces and lowercase shell assignments in values.
    matches = list(FIELD.finditer(line))
    ends = [match.start() for match in matches[1:]] + [len(line)]
    return {match[1]: line[match.end():end].strip() for match, end in zip(matches, ends)}


def number(value):
    try:
        result = float(value)
        return result if math.isfinite(result) and result >= 0 else 0
    except (ValueError, TypeError):
        return 0


def memory_mb(value):
    match = re.fullmatch(r"(\d+(?:\.\d+)?)\s*([KMGT]?)(?:i?B)?", value.strip(), re.I)
    if not match:
        return None
    scale = {"K": 1 / 1024, "M": 1, "": 1, "G": 1024, "T": 1024 ** 2}
    return float(match[1]) * scale[match[2].upper()]


def format_mem(mb, digits=1):
    return f"{mb / 1024:.{digits}f} GB" if mb >= 1024 else f"{mb:.{digits}f} MB"


def duration(value):
    match = re.fullmatch(r"(?:(\d+)-)?(?:(\d+):)?(\d+):(\d{2})", value)
    if not match:
        return 0, "00:00:00"
    days, hours, minutes, seconds = (int(part or 0) for part in match.groups())
    elapsed = ((days * 24 + hours) * 60 + minutes) * 60 + seconds
    return elapsed, f"{days * 24 + hours:02}:{minutes:02}:{seconds:02}"


TOOLS = [
    ("DC 综合", r"(?<![a-z0-9])(?:dc_shell|syn_|dc_)"),
    ("VCS 仿真", r"(?<![a-z0-9])simv(?![a-z0-9])"),
    ("VCS 编译", r"(?<![a-z0-9])vcs1?(?![a-z0-9])"),
    ("SpyGlass Lint", r"(?<![a-z0-9])(?:sg_shell|spyglass)"),
    ("PrimeTime", r"(?<![a-z0-9])(?:pt_shell|primetime)"),
    ("Verdi 波形", r"(?<![a-z0-9])(?:verdi|fsdbreport)"),
    ("VNC / 桌面", r"(?<![a-z0-9])(?:xvnc|vncserver|firefox)(?![a-z0-9])"),
    ("VS Code / 工具", r"(?<![a-z0-9])(?:vscode-server|rg|node)(?![a-z0-9])"),
    ("Python / 脚本", r"(?<![a-z0-9])(?:python[\d.]*|bash|sh)(?![a-z0-9])"),
]


def compile_custom_patterns(mapping):
    if not isinstance(mapping, dict):
        raise ValueError("custom_tool_patterns 必须是分类名到工具名列表的 JSON 对象")
    patterns = []
    for label, names in mapping.items():
        if (not isinstance(label, str) or not label.strip() or not isinstance(names, list)
                or not all(isinstance(name, str) and name.strip() for name in names)):
            raise ValueError("custom_tool_patterns 需要非空分类名，每个工具名必须是非空字符串")
        if names:
            alternatives = "|".join(re.escape(name.strip()) for name in names)
            patterns.append((label, re.compile(r"(?<!\w)(?:" + alternatives + r")(?!\w)", re.I)))
    return patterns


def category_for(name, command, directory, custom_patterns=()):
    word = re.match(r'''\s*("[^"]+"|'[^']+'|\S+)''', command)
    executable = PurePosixPath(word[1].strip("\"'")).name if word else ""
    # An output named simv is common in compiler commands and waveform viewers.
    # Prefer the invoked tool, then the Slurm job name, before searching arguments.
    contexts = (executable, name, command, directory)
    for context in contexts:
        for label, pattern in custom_patterns:
            if pattern.search(context):
                return label
    if "+uvm_testname=" in command.lower():
        return "VCS 仿真"
    for context in contexts:
        for label, pattern in TOOLS[:-1]:
            if re.search(pattern, context, re.I):
                return label
    label, pattern = TOOLS[-1]
    if re.search(pattern, " ".join((executable, name, command)), re.I):
        return label
    return "其他任务"


def describe(name, command, directory, custom_patterns=()):
    category = category_for(name, command, directory, custom_patterns)
    summary = ""
    patterns = {
        "VCS 仿真": r"\+UVM_TESTNAME=([\w.:-]+)",
        "VCS 编译": r"(?:^|\s)-top(?:=|\s+)([\w.:-]+)",
        "DC 综合": r"(?:^|[\s/])([^/\s\"']+\.tcl)\b",
    }
    if category in patterns:
        match = re.search(patterns[category], command, re.I)
        if match:
            summary = match[1]
    if not summary:
        script = re.search(r"(?:^|[/\s\"'])([^/\s\"']+\.(?:sbatch|sh|py|tcl|log))\b", command)
        summary = script[1] if script else PurePosixPath(directory).name or name
    return category, summary[:96]


def compute_nodes(text):
    nodes = []
    for line in text.splitlines():
        row = fields(line)
        if "NodeName" not in row:
            continue
        total, alloc = (int(number(row.get(key))) for key in ("CPUTot", "CPUAlloc"))
        mem, used = (number(row.get(key)) for key in ("RealMemory", "AllocMem"))
        nodes.append(dict(
            name=row["NodeName"], role="compute", partition=row.get("Partitions", ""),
            state=row.get("State", "UNKNOWN"), cpu_total=total, cpu_used_or_alloc=alloc,
            cpu_free=max(0, total - alloc), cpu_load_1m=number(row.get("CPULoad")),
            cpu_load_5m=None, cpu_load_15m=None, mem_total_mb=mem, mem_used_or_alloc_mb=used,
            mem_available_or_unalloc_mb=max(0, mem - used), mem_os_free_mb=number(row.get("FreeMem")),
            uptime="Boot " + row.get("BootTime", "Unknown"),
        ))
    return nodes


def rss_by_job(text):
    result = {}
    for line in text.splitlines():
        parts = line.strip().split("|")
        if len(parts) >= 2:
            job_id = parts[0].split(".")[0]
            rss = memory_mb(parts[1])
            if rss is not None:
                result[job_id] = max(result.get(job_id, 0), rss)
    return result


def slurm_tasks(raw, custom_patterns=()):
    active_ids = set(raw["queue"].split())
    rss = rss_by_job(raw.get("rss", ""))
    tasks = []
    for line in raw["jobs"].splitlines():
        row = fields(line)
        job_id, state = row.get("JobId"), row.get("JobState")
        if job_id not in active_ids or state not in ACTIVE:
            continue
        name = row.get("JobName", job_id)
        raw_dir, raw_cmd = row.get("WorkDir", ""), row.get("Command", "")
        directory = "" if raw_dir in NULLS else raw_dir
        command = "" if raw_cmd in NULLS else raw_cmd
        category, summary = describe(name, command, directory, custom_patterns)
        match = re.search(r"(?:^|,)mem=([^,\s]+)", row.get("TRES", ""))
        mem = memory_mb(match[1]) if match else None
        if mem is None:
            mem = memory_mb(row.get("MinMemoryNode", ""))
        default_mem = mem is not None and mem <= 4
        label = "未限额 (默认1M)" if default_mem else "未知"
        if mem is not None and not default_mem:
            label = format_mem(mem) + " (申请)"
        measured = rss.get(job_id)
        if measured is not None:
            label += " · " + format_mem(measured, 2) + " (RSS)"
        seconds, elapsed = duration(row.get("RunTime", ""))
        reason, node = row.get("Reason", ""), row.get("NodeList", "")
        raw_limit, raw_start = row.get("TimeLimit", ""), row.get("StartTime", "")
        tasks.append(dict(
            id="slurm-" + job_id, source="slurm", job_id=job_id, pid=None,
            user=re.sub(r"\(\d+\)$", "", row.get("UserId", "unknown")),
            node="" if node in NULLS else node, partition=row.get("Partition", ""),
            state=state, reason=None if reason in NULLS else reason, tool_category=category,
            name=name, summary=summary, cores=number(row.get("NumCPUs")), cpu_percent=None,
            mem_mb=mem or 0.0, mem_rss_mb=measured, mem_is_default_min=default_mem,
            mem_label=label, elapsed_sec=seconds, elapsed_str=elapsed,
            time_limit_str="" if raw_limit in NULLS else raw_limit,
            start_time=None if raw_start in NULLS else raw_start,
            work_dir=directory, command=command,
        ))
    return tasks


def user_row():
    return dict(slurm_alloc_cores=0, slurm_mem_alloc_mb=0.0, slurm_running_count=0,
                slurm_pending_count=0, login_proc_count=0, has_login_heavy_load=False)


def login_processes(raw, users, tasks, custom_patterns=()):
    cpu = Counter()
    rss = Counter()
    excluded = set(raw["exclude_pids"])
    for line in raw["ps"].splitlines():
        parts = line.split(None, 8)
        if len(parts) < 8:
            continue
        username, pid, pcpu, _, kb, seconds, _, comm = parts[:8]
        pid = int(pid)
        if username in SYSTEM_USERS or username.startswith("systemd-") or pid in excluded:
            continue
        pcpu, kb, seconds = float(pcpu), int(kb), int(seconds)
        cpu[username] += pcpu
        rss[username] += kb
        user = users[username]
        user["login_proc_count"] += 1
        if comm in EDA:
            user["has_login_heavy_load"] = True
        elif pcpu < 5 and kb < 262144:
            continue
        command = parts[8] if len(parts) == 9 else comm
        category, summary = describe(comm, command, "", custom_patterns)
        mb = round(kb / 1024, 1)
        tasks.append(dict(
            id=f"login-{pid}", source="login", job_id=None, pid=pid, user=username,
            node=raw["host"], partition="login", state="RUNNING", reason="登录节点直跑",
            tool_category=category, name=comm, summary=summary, cores=round(pcpu / 100, 2),
            cpu_percent=pcpu, mem_mb=mb, mem_rss_mb=mb, mem_is_default_min=False,
            mem_label=format_mem(mb, 2) + " (RSS)", elapsed_sec=seconds,
            elapsed_str=f"{seconds // 3600:02}:{seconds // 60 % 60:02}:{seconds % 60:02}",
            time_limit_str=None, start_time=None, work_dir=None, command=command,
        ))
    for name, user in users.items():
        user["login_cpu_cores"] = round(cpu[name] / 100, 2)
        user["login_rss_mb"] = round(rss[name] / 1024, 1)
        user["has_login_heavy_load"] |= user["login_cpu_cores"] >= 0.5
    return round(sum(cpu.values()) / 100, 2)


def login_node(raw, used):
    mem = {key: int(value) / 1024 for key, value in
           re.findall(r"^(MemTotal|MemAvailable|MemFree):\s+(\d+)", raw["meminfo"], re.M)}
    available = mem.get("MemAvailable", mem["MemFree"])
    load = [float(value) for value in raw["loadavg"].split()[:3]]
    hours = int(float(raw["uptime"].split()[0])) // 3600
    return dict(name=raw["host"], role="login", partition="login", state="ONLINE",
                cpu_total=raw["cpu_count"], cpu_used_or_alloc=used,
                cpu_free=round(max(0, raw["cpu_count"] - used), 2),
                cpu_load_1m=load[0], cpu_load_5m=load[1], cpu_load_15m=load[2],
                mem_total_mb=mem["MemTotal"], mem_used_or_alloc_mb=mem["MemTotal"] - available,
                mem_available_or_unalloc_mb=available, mem_os_free_mb=mem["MemFree"],
                uptime=f"{hours // 24}d {hours % 24}h")


def cluster_summary(nodes, login, users, recommend_ratio=0.4):
    def total(key):
        return sum(node[key] for node in nodes)

    free = max(0, total("cpu_total") - total("cpu_used_or_alloc"))
    return dict(
        compute_cpu_total=total("cpu_total"), compute_cpu_alloc=total("cpu_used_or_alloc"),
        compute_cpu_free=free, compute_cpu_load=round(total("cpu_load_1m"), 2),
        recommended_job_cores=int(free * recommend_ratio), compute_mem_total_mb=total("mem_total_mb"),
        compute_mem_alloc_mb=total("mem_used_or_alloc_mb"),
        compute_mem_unalloc_mb=total("mem_available_or_unalloc_mb"),
        compute_mem_free_mb=total("mem_os_free_mb"),
        slurm_running_jobs=sum(u["slurm_running_count"] for u in users),
        slurm_pending_jobs=sum(u["slurm_pending_count"] for u in users),
        login_cpu_total=login["cpu_total"], login_cpu_load_1m=login["cpu_load_1m"],
        login_cpu_used_cores=login["cpu_used_or_alloc"], login_mem_total_mb=login["mem_total_mb"],
        login_mem_used_mb=login["mem_used_or_alloc_mb"],
        login_mem_available_mb=login["mem_available_or_unalloc_mb"], active_users_count=len(users),
    )


def normalize(raw, recommend_ratio=0.4, custom_tool_patterns=None):
    custom_patterns = compile_custom_patterns(custom_tool_patterns) if custom_tool_patterns else ()
    nodes = compute_nodes(raw["nodes"])
    tasks = slurm_tasks(raw, custom_patterns)
    users = defaultdict(user_row)
    job_users = set()
    for task in tasks:
        name = task["user"]
        job_users.add(name)
        user = users[name]
        if task["state"] in ALLOCATED:
            user["slurm_alloc_cores"] += int(task["cores"])
            user["slurm_mem_alloc_mb"] += task["mem_mb"]
            user["slurm_running_count"] += 1
        elif task["state"] == "PENDING":
            user["slurm_pending_count"] += 1
    used = login_processes(raw, users, tasks, custom_patterns)
    login = login_node(raw, used)
    tools = defaultdict(Counter)
    for task in tasks:
        tools[task["user"]][task["tool_category"]] += 1
    active = []
    for name, user in users.items():
        if name not in job_users and user["login_cpu_cores"] < 0.05 and user["login_rss_mb"] < 100:
            continue
        active.append(dict(
            user, user=name, total_cores=round(user["slurm_alloc_cores"] + user["login_cpu_cores"], 2),
            total_mem_mb=round(user["slurm_mem_alloc_mb"] + user["login_rss_mb"], 1),
            top_tools=[key for key, count in tools[name].most_common(3)],
        ))
    active.sort(key=lambda u: (-u["total_cores"], -u["total_mem_mb"], u["user"]))
    priority = {"RUNNING": 0, "COMPLETING": 1, "SUSPENDED": 2, "CONFIGURING": 3, "PENDING": 4}
    tasks.sort(key=lambda t: (priority[t["state"]], -t["cores"], -t["mem_mb"], t["id"]))
    return dict(cluster_summary=cluster_summary(nodes, login, active, recommend_ratio),
                nodes=nodes + [login], users=active, tasks=tasks)
