"""Read-only Linux probe. This source runs in memory on the SSH login node."""

import json
import os
import pwd
import re
import socket
import subprocess


def read_proc(name):
    with open("/proc/" + name) as source:
        return source.read()


def query(args, timeout=6):
    env = dict(os.environ, LC_ALL="C")
    proc = subprocess.Popen(args, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env)
    try:
        stdout, stderr = proc.communicate(timeout=timeout)
    except subprocess.TimeoutExpired:
        proc.kill()
        proc.communicate()
        raise RuntimeError("%s timed out" % args[0])
    if proc.returncode:
        detail = stderr.decode("utf-8", "replace").strip()[:400]
        raise RuntimeError("%s: %s" % (args[0], detail or proc.returncode))
    return stdout.decode("utf-8", "replace"), proc.pid


def collect():
    nodes, _ = query(["scontrol", "-o", "show", "node"])
    queue, _ = query(["squeue", "-h", "-o", "%A"])
    jobs = query(["scontrol", "-o", "show", "job"])[0] if queue.strip() else ""
    active = set(queue.split())
    me = pwd.getpwuid(os.getuid()).pw_name
    user_tag = "UserId=" + me + "("
    running = []
    for line in jobs.splitlines():
        job = re.match(r"\s*JobId=(\d+)\s", line)
        if (job and job.group(1) in active and user_tag in line
                and re.search(r"(?:^|\s)JobState=RUNNING(?:\s|$)", line)):
            running.append(job.group(1))
    rss = ""
    if running:
        try:
            rss, _ = query(["sstat", "-P", "-n", "-a", "-j", ",".join(running),
                            "--format=JobID,MaxRSS,AveRSS"], timeout=2)
        except (OSError, RuntimeError):
            pass
    ps, ps_pid = query(["ps", "-eo", "user:64,pid,pcpu,pmem,rss,etimes,state,comm,args",
                        "--no-headers"])
    return dict(nodes=nodes, queue=queue, jobs=jobs, rss=rss, ps=ps,
                exclude_pids=[os.getpid(), os.getppid(), ps_pid], host=socket.gethostname(),
                cpu_count=os.cpu_count() or 1, loadavg=read_proc("loadavg"),
                meminfo=read_proc("meminfo"), uptime=read_proc("uptime"))


if __name__ == "__main__":
    try:
        payload = collect()
    except Exception as exc:
        payload = {"probe_error": str(exc)}
    print("===SERVER_MONITOR_BEGIN===")
    print(json.dumps(payload, ensure_ascii=True))
    print("===SERVER_MONITOR_END===")
