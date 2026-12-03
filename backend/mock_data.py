"""Synthetic probe output, fed through the same parser as live data."""

import time


def mock_probe():
    load = int(time.time() // 6) % 9
    return dict(
        host="login-1", cpu_count=16, loadavg=f"{3.0 + load:.2f} 6.00 4.00 4/1200 123",
        meminfo="MemTotal: 131072000 kB\nMemAvailable: 81920000 kB\nMemFree: 4096000 kB",
        uptime="864000.00 100.0", exclude_pids=[], queue="81001\n81002\n81003\n",
        nodes=("NodeName=compute-1 State=MIXED Partitions=compute CPUTot=64 CPUAlloc=24 "
               f"CPULoad={23 + load}.00 RealMemory=524288 AllocMem=49152 FreeMem=327680 "
               "BootTime=2026-01-01T08:00:00"),
        jobs=(
            "JobId=81001 JobName=soc_dc_synth UserId=alice(1001) JobState=RUNNING "
            "Reason=None NodeList=compute-1 Partition=compute NumCPUs=16 TRES=cpu=16,mem=32G,node=1 "
            "RunTime=02:12:34 TimeLimit=06:00:00 StartTime=2026-01-02T09:00:00 "
            "Command=/workspace/demo_soc/syn/run_dc.sbatch WorkDir=/workspace/demo_soc/syn\n"
            "JobId=81002 JobName=sim_axi_smoke UserId=bob(1002) JobState=RUNNING "
            "Reason=None NodeList=compute-1 Partition=compute NumCPUs=8 TRES=cpu=8,mem=16G,node=1 "
            "RunTime=00:24:12 TimeLimit=01:00:00 StartTime=2026-01-02T10:00:00 "
            "Command=/demo/sim/simv +UVM_TESTNAME=axi_read_smoke WorkDir=/demo/sim\n"
            "JobId=81003 JobName=vcs_compile UserId=charlie(1003) JobState=PENDING "
            "Reason=Priority NodeList=(null) Partition=compute NumCPUs=48 TRES=cpu=48,mem=1M,node=1 "
            "RunTime=00:00:00 TimeLimit=03:00:00 StartTime=Unknown "
            "Command=/demo/compile/build.sh WorkDir=/demo/compile"
        ),
        rss="81001.batch|12G|8G|\n",
        ps=(f"bob 3001 {135 + load}.0 2.0 3145728 4321 R vcs1 vcs1 -top core_top\n"
            "alice 3002 0.1 0.2 327680 9123 S node /demo/.vscode-server/node\n"
            "root 1 0.1 0.1 65536 987654 S init /sbin/init"),
    )
