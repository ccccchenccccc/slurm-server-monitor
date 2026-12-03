(() => {
  "use strict";

  const THEME_STORAGE_KEY = "slurm_server_monitor_theme_v1";
  const DEFAULT_POLL_INTERVAL_SEC = 30;
  const HEARTBEAT_INTERVAL_MS = 15000;
  const RING_CIRCUMFERENCE = 2 * Math.PI * 11; // r = 11 => ~69.115
  const COMPUTE_FREE_MEM_WARN_MB = 32 * 1024; // 32 GB
  const LOGIN_AVAIL_MEM_WARN_MB = 16 * 1024;  // 16 GB

  const SERIES_CONFIG = [
    {
      key: "compute_cpu",
      label: "compute-1 核分配率",
      colorVar: "--nv-green-line",
      fallbackColor: "#68A800",
      getPct: (p) => calcPct(p.compute_cpu_alloc, p.compute_cpu_total),
      getDetail: (p) =>
        `${fmtCores(p.compute_cpu_alloc)}/${fmtCores(p.compute_cpu_total)} 核 (Load ${fmtNum(p.compute_cpu_load, 2)})`,
    },
    {
      key: "compute_mem",
      label: "compute-1 内存分配率",
      colorVar: "--series-teal",
      fallbackColor: "#0D9488",
      getPct: (p) => calcPct(p.compute_mem_alloc_mb, p.compute_mem_total_mb),
      getDetail: (p) =>
        `${fmtGB(p.compute_mem_alloc_mb)}/${fmtGB(p.compute_mem_total_mb)} GB`,
    },
    {
      key: "login_cpu",
      label: "login-1 CPU 占用率",
      colorVar: "--series-amber",
      fallbackColor: "#D97706",
      getPct: (p) => calcPct(p.login_cpu_used_cores, p.login_cpu_total),
      getDetail: (p) =>
        `${fmtCores(p.login_cpu_used_cores)}/${fmtCores(p.login_cpu_total)} 核 (1m ${fmtNum(p.login_cpu_load_1m, 2)})`,
    },
    {
      key: "login_mem",
      label: "login-1 内存使用率",
      colorVar: "--series-slate",
      fallbackColor: "#2563EB",
      getPct: (p) => calcPct(p.login_mem_used_mb, p.login_mem_total_mb),
      getDetail: (p) =>
        `${fmtGB(p.login_mem_used_mb)}/${fmtGB(p.login_mem_total_mb)} GB`,
    },
  ];

  // =========================================================================
  // Application State
  // =========================================================================
  const urlParams = new URLSearchParams(window.location.search);
  const demoMode = isDemoParam(urlParams.get("demo"));
  const apiBase = resolveApiBase(urlParams.get("api"));

  const state = {
    demoMode,
    apiBase,
    pollIntervalSec: DEFAULT_POLL_INTERVAL_SEC,
    paused: false,
    inFlight: false,
    nextRefreshAt: Date.now() + DEFAULT_POLL_INTERVAL_SEC * 1000,
    lastFetchCompletedAt: 0,

    lastValidSnapshot: null,
    historyPoints: [],
    taskMap: new Map(),

    // Health
    hasError: false,
    isStale: false,
    errorMessage: "",

    // UI Filters & Sorting
    userSortBy: "cores", // "cores" | "mem"
    selectedUser: null,
    activeTab: "all", // "all" | "slurm_running" | "slurm_pending" | "login"
    selectedTool: "all",
    searchQuery: "",
    sortKey: "cores",
    sortDir: "desc",
    expandedTaskIds: new Set(),

    // Chart
    visibleSeries: {
      compute_cpu: true,
      compute_mem: true,
      login_cpu: true,
      login_mem: true,
    },
    chartHoverIndex: -1,
    chartLayout: null,

    // Demo generator tick
    demoTick: 0,
    demoHistory: [],
  };

  let toastTimer = null;

  // =========================================================================
  // DOM References
  // =========================================================================
  const dom = {};

  function cacheDom() {
    const ids = [
      "page-title",
      "source-badge",
      "demo-badge",
      "health-badge",
      "health-text",
      "collected-at",
      "collection-duration",
      "countdown-box",
      "countdown-ring-arc",
      "countdown-text",
      "btn-toggle-pause",
      "icon-pause",
      "icon-play",
      "btn-pause-label",
      "btn-refresh",
      "icon-refresh",
      "btn-refresh-label",
      "btn-theme",
      "icon-sun",
      "icon-moon",
      "alert-banner",
      "alert-title",
      "alert-detail",
      "btn-alert-retry",

      // Compute card
      "compute-node-name",
      "compute-uptime",
      "compute-state-badge",
      "compute-cpu-alloc",
      "compute-cpu-total",
      "compute-cpu-pct",
      "compute-cpu-bar",
      "compute-free-stat",
      "compute-cpu-free",
      "compute-cpu-load",
      "compute-rec-cores",
      "compute-mem-alloc",
      "compute-mem-total",
      "compute-mem-pct",
      "compute-mem-bar",
      "compute-mem-unalloc",
      "compute-mem-free-chip",
      "compute-mem-free",
      "slurm-running-jobs",
      "slurm-pending-jobs",
      "active-users-count",
      "quick-filter-running",
      "quick-filter-pending",

      // Login card
      "login-node-name",
      "login-uptime",
      "login-heavy-warning",
      "login-state-badge",
      "login-cpu-used",
      "login-cpu-total",
      "login-cpu-pct",
      "login-cpu-bar",
      "login-load-1m-stat",
      "login-load-1m",
      "login-load-5m",
      "login-load-15m",
      "login-mem-used",
      "login-mem-total",
      "login-mem-pct",
      "login-mem-bar",
      "login-mem-avail-chip",
      "login-mem-avail",
      "login-mem-os-free",
      "login-task-count",
      "login-heavy-users-count",
      "quick-filter-login",

      // Chart
      "history-point-count",
      "history-time-range",
      "chart-legend",
      "chart-stage",
      "trend-svg",
      "chart-empty",
      "chart-tooltip",

      // Users
      "users-count-badge",
      "users-list",

      // Tasks
      "tasks-filtered-summary",
      "task-search-input",
      "btn-clear-search",
      "status-tabs",
      "tab-count-all",
      "tab-count-running",
      "tab-count-pending",
      "tab-count-login",
      "tool-filter-bar",
      "active-filters-bar",
      "active-filters-chips",
      "btn-reset-filters",
      "tasks-table",
      "tasks-tbody",
      "toast",
    ];

    for (const id of ids) {
      dom[id] = document.getElementById(id);
    }
  }

  // =========================================================================
  // Security & Formatting Helpers
  // =========================================================================
  function escapeHtml(value) {
    if (value === null || value === undefined) return "";
    return String(value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function isDemoParam(val) {
    if (!val) return false;
    const normalized = String(val).trim().toLowerCase();
    return normalized === "1" || normalized === "true" || normalized === "yes";
  }

  function resolveApiBase(rawApi) {
    if (!rawApi) return "";
    const trimmed = String(rawApi).trim().replace(/\/+$/, "");
    if (/^https?:\/\/[^/\s]+/i.test(trimmed) || trimmed.startsWith("/")) {
      return trimmed;
    }
    return "";
  }

  function safeNum(val, fallback = 0) {
    if (val === null || val === undefined || val === "") return fallback;
    const n = Number(val);
    return Number.isFinite(n) ? n : fallback;
  }

  function hasNum(val) {
    return val !== null && val !== undefined && val !== "" && Number.isFinite(Number(val));
  }

  function safeStr(val, fallback = "--") {
    if (val === null || val === undefined) return fallback;
    const s = String(val).trim();
    return s.length > 0 ? s : fallback;
  }

  function calcPct(used, total) {
    const u = safeNum(used, 0);
    const t = safeNum(total, 0);
    if (t <= 0) return 0;
    return Math.max(0, (u / t) * 100);
  }

  function fmtNum(val, digits = 1, fallback = "--") {
    if (!hasNum(val)) return fallback;
    return Number(val).toFixed(digits);
  }

  function fmtCores(val, fallback = "--") {
    if (!hasNum(val)) return fallback;
    const n = Number(val);
    if (Math.abs(n - Math.round(n)) < 0.05) {
      return String(Math.round(n));
    }
    return n.toFixed(1);
  }

  function fmtGB(mb, digits = 1, fallback = "--") {
    if (!hasNum(mb)) return fallback;
    return (Number(mb) / 1024).toFixed(digits);
  }

  function fmtClockTime(isoOrEpoch, includeSeconds = true) {
    let date = null;
    if (hasNum(isoOrEpoch)) {
      date = new Date(Number(isoOrEpoch));
    } else if (typeof isoOrEpoch === "string" && isoOrEpoch.trim()) {
      date = new Date(isoOrEpoch);
    }
    if (!date || Number.isNaN(date.getTime())) {
      return "--:--:--";
    }
    const hh = String(date.getHours()).padStart(2, "0");
    const mm = String(date.getMinutes()).padStart(2, "0");
    const ss = String(date.getSeconds()).padStart(2, "0");
    return includeSeconds ? `${hh}:${mm}:${ss}` : `${hh}:${mm}`;
  }

  function fmtDateTime(isoOrEpoch) {
    let date = null;
    if (hasNum(isoOrEpoch)) {
      date = new Date(Number(isoOrEpoch));
    } else if (typeof isoOrEpoch === "string" && isoOrEpoch.trim()) {
      date = new Date(isoOrEpoch);
    }
    if (!date || Number.isNaN(date.getTime())) {
      return safeStr(isoOrEpoch, "--");
    }
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, "0");
    const d = String(date.getDate()).padStart(2, "0");
    return `${y}-${m}-${d} ${fmtClockTime(date.getTime(), true)}`;
  }

  function getToolBadgeClass(category) {
    const c = String(category || "").toLowerCase();
    if (c.includes("dc") || c.includes("综合") || c.includes("synth")) return "tool-dc";
    if (c.includes("vcs") && (c.includes("编译") || c.includes("comp"))) return "tool-vcs-comp";
    if (c.includes("vcs") || c.includes("仿真") || c.includes("sim") || c.includes("verilator") || c.includes("iverilog")) {
      return "tool-vcs-sim";
    }
    if (c.includes("spyglass") || c.includes("lint")) return "tool-lint";
    if (c.includes("primetime") || c.includes("sta") || c.includes("pt")) return "tool-pt";
    if (c.includes("verdi") || c.includes("波形") || c.includes("formality")) return "tool-verdi";
    return "tool-other";
  }

  function getNodeStateClass(stateStr) {
    const s = String(stateStr || "").toUpperCase();
    if (s.includes("DOWN") || s.includes("DRAIN") || s.includes("FAIL") || s.includes("OFFLINE")) {
      return "status-crit";
    }
    if (s.includes("ALLOC") || s.includes("BUSY") || s.includes("COMPLET")) {
      return "status-warn";
    }
    if (s.includes("MIXED") || s.includes("IDLE") || s.includes("ONLINE") || s.includes("UP")) {
      return "status-ok";
    }
    return "status-neutral";
  }

  function showToast(msg) {
    if (!dom.toast) return;
    dom.toast.textContent = msg;
    dom.toast.classList.remove("hidden");
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      dom.toast.classList.add("hidden");
    }, 2200);
  }

  async function copyToClipboard(text) {
    const str = String(text ?? "");
    if (!str) return false;
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
        await navigator.clipboard.writeText(str);
        return true;
      }
    } catch (_err) {
      // Fallback to textarea copy for non-HTTPS intranet environments
    }

    try {
      const ta = document.createElement("textarea");
      ta.value = str;
      ta.setAttribute("readonly", "");
      ta.style.position = "fixed";
      ta.style.top = "-9999px";
      ta.style.left = "-9999px";
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      document.body.removeChild(ta);
      return ok;
    } catch (_err2) {
      return false;
    }
  }

  // =========================================================================
  // Theme & Title Handling
  // =========================================================================
  function initCustomTitle() {
    const rawTitle = urlParams.get("title");
    if (!rawTitle) return;
    const customTitle = String(rawTitle).trim();
    if (!customTitle) return;
    document.title = customTitle;
    if (dom["page-title"]) {
      dom["page-title"].textContent = customTitle;
    }
  }

  function initTheme() {
    let saved = "light";
    try {
      const stored = localStorage.getItem(THEME_STORAGE_KEY);
      if (stored === "light" || stored === "dark") {
        saved = stored;
      }
    } catch (_err) {
      // Ignore storage restrictions
    }
    applyTheme(saved, false);
  }

  function applyTheme(theme, persist = true) {
    const valid = theme === "light" ? "light" : "dark";
    document.documentElement.setAttribute("data-theme", valid);
    if (dom["icon-sun"] && dom["icon-moon"]) {
      dom["icon-sun"].classList.toggle("hidden", valid === "light");
      dom["icon-moon"].classList.toggle("hidden", valid === "dark");
    }
    if (persist) {
      try {
        localStorage.setItem(THEME_STORAGE_KEY, valid);
      } catch (_err) {
        // Ignore storage restrictions
      }
    }
    // Re-render SVG chart so CSS theme colors stay crisp
    if (state.historyPoints.length > 0) {
      renderTrendChart();
    }
  }

  // =========================================================================
  // Demo Mode Data Generator (?demo=1)
  // =========================================================================
  function buildDemoPayload() {
    state.demoTick += 1;
    const now = Date.now();
    const jitter = Math.sin(state.demoTick * 0.8);

    const computeAlloc = Math.min(64, Math.max(54, Math.round(60 + jitter * 2)));
    const computeFree = 64 - computeAlloc;
    const computeLoad = Number((computeAlloc - 0.2 + Math.cos(state.demoTick) * 0.8).toFixed(2));
    const recCores = Math.floor(computeFree * 0.4);
    const computeMemAlloc = Math.round(163840 + jitter * 4096);
    const computeMemTotal = 524288;
    const computeMemFree = Math.max(16384, Math.round(24576 - jitter * 2048));

    const loginUsedCores = Number((10.4 + Math.cos(state.demoTick * 0.6) * 1.4).toFixed(1));
    const loginLoad1m = Number((13.2 + Math.cos(state.demoTick * 0.6) * 1.2).toFixed(2));
    const loginMemUsed = Math.round(73728 + jitter * 1024);
    const loginMemTotal = 131072;

    const tasks = [
      {
        id: "slurm-104201",
        source: "slurm",
        job_id: "104201",
        pid: null,
        user: "alice",
        node: "compute-1",
        partition: "compute",
        state: "RUNNING",
        reason: null,
        tool_category: "DC 综合",
        name: "cpu_subsys_syn",
        summary: "run_syn.sbatch",
        cores: 8.0,
        cpu_percent: null,
        mem_mb: 32768.0,
        mem_rss_mb: null,
        mem_is_default_min: false,
        mem_label: "32.0 GB (申请)",
        elapsed_sec: 18600 + state.demoTick * 30,
        elapsed_str: "05:10:00",
        time_limit_str: "06:00:00",
        start_time: new Date(now - 18600 * 1000).toISOString(),
        work_dir: "/home/alice/projects/soc_demo/syn/cpu_subsys",
        command: "sbatch /home/alice/projects/soc_demo/syn/cpu_subsys/run_syn.sbatch --corner typical",
      },
      {
        id: "slurm-104205",
        source: "slurm",
        job_id: "104205",
        pid: null,
        user: "bob",
        node: "compute-1",
        partition: "compute",
        state: "RUNNING",
        reason: null,
        tool_category: "VCS 仿真",
        name: "axi_fabric_sim",
        summary: "./simv +UVM_TESTNAME=axi_burst_smoke",
        cores: 16.0,
        cpu_percent: null,
        mem_mb: 49152.0,
        mem_rss_mb: null,
        mem_is_default_min: false,
        mem_label: "48.0 GB (申请)",
        elapsed_sec: 5400 + state.demoTick * 30,
        elapsed_str: "01:30:00",
        time_limit_str: "08:00:00",
        start_time: new Date(now - 5400 * 1000).toISOString(),
        work_dir: "/workspace/soc_demo/sim/axi_fabric",
        command: "./simv +UVM_TESTNAME=axi_burst_smoke +UVM_VERBOSITY=UVM_LOW +ntb_random_seed=1001 -l axi_burst_smoke.log",
      },
      {
        id: "slurm-104212",
        source: "slurm",
        job_id: "104212",
        pid: null,
        user: "charlie",
        node: "compute-1",
        partition: "compute",
        state: "RUNNING",
        reason: null,
        tool_category: "PrimeTime",
        name: "top_sta_check",
        summary: "pt_shell -f scripts/run_sta.tcl",
        cores: 12.0,
        cpu_percent: null,
        mem_mb: 65536.0,
        mem_rss_mb: null,
        mem_is_default_min: false,
        mem_label: "64.0 GB (申请)",
        elapsed_sec: 9000 + state.demoTick * 30,
        elapsed_str: "02:30:00",
        time_limit_str: "12:00:00",
        start_time: new Date(now - 9000 * 1000).toISOString(),
        work_dir: "/workspace/soc_demo/sta/top_signoff",
        command: "pt_shell -f /workspace/soc_demo/sta/top_signoff/scripts/run_sta.tcl -output_log_file top_sta.log",
      },
      {
        id: "slurm-104218",
        source: "slurm",
        job_id: "104218",
        pid: null,
        user: "diana",
        node: "compute-1",
        partition: "compute",
        state: "RUNNING",
        reason: null,
        tool_category: "SpyGlass Lint",
        name: "rtl_lint_check",
        summary: "spyglass -project soc_demo.prj",
        cores: 8.0,
        cpu_percent: null,
        mem_mb: 1.0,
        mem_rss_mb: null,
        mem_is_default_min: true,
        mem_label: "1 MB (默认)",
        elapsed_sec: 1500 + state.demoTick * 30,
        elapsed_str: "00:25:00",
        time_limit_str: "04:00:00",
        start_time: new Date(now - 1500 * 1000).toISOString(),
        work_dir: "/workspace/soc_demo/lint/spyglass_run",
        command: "spyglass -project soc_demo.prj -goal lint/lint_rtl -batch",
      },
      {
        id: "slurm-104224",
        source: "slurm",
        job_id: "104224",
        pid: null,
        user: "evan",
        node: "compute-1",
        partition: "compute",
        state: "RUNNING",
        reason: null,
        tool_category: "VCS 仿真",
        name: "dma_stress_suite",
        summary: "bash run_regression.sh -j 16",
        cores: 16.0,
        cpu_percent: null,
        mem_mb: 16384.0,
        mem_rss_mb: null,
        mem_is_default_min: false,
        mem_label: "16.0 GB (申请)",
        elapsed_sec: 3300 + state.demoTick * 30,
        elapsed_str: "00:55:00",
        time_limit_str: "06:00:00",
        start_time: new Date(now - 3300 * 1000).toISOString(),
        work_dir: "/workspace/soc_demo/verif/dma_stress",
        command: "bash /workspace/soc_demo/verif/dma_stress/run_regression.sh -j 16",
      },
      {
        id: "slurm-104231",
        source: "slurm",
        job_id: "104231",
        pid: null,
        user: "charlie",
        node: "compute-1",
        partition: "compute",
        state: "PENDING",
        reason: "Resources",
        tool_category: "DC 综合",
        name: "noc_syn_opt",
        summary: "run_noc_syn.sbatch",
        cores: 12.0,
        cpu_percent: null,
        mem_mb: 32768.0,
        mem_rss_mb: null,
        mem_is_default_min: false,
        mem_label: "32.0 GB (申请)",
        elapsed_sec: 0,
        elapsed_str: "00:00:00",
        time_limit_str: "10:00:00",
        start_time: null,
        work_dir: "/workspace/soc_demo/syn/noc_opt",
        command: "sbatch run_noc_syn.sbatch",
      },
      {
        id: "slurm-104235",
        source: "slurm",
        job_id: "104235",
        pid: null,
        user: "bob",
        node: "compute-1",
        partition: "compute",
        state: "PENDING",
        reason: "Priority",
        tool_category: "VCS 仿真",
        name: "nightly_sim_reg",
        summary: "nightly_reg.sbatch",
        cores: 8.0,
        cpu_percent: null,
        mem_mb: 16384.0,
        mem_rss_mb: null,
        mem_is_default_min: false,
        mem_label: "16.0 GB (申请)",
        elapsed_sec: 0,
        elapsed_str: "00:00:00",
        time_limit_str: "12:00:00",
        start_time: null,
        work_dir: "/workspace/soc_demo/sim/nightly",
        command: "sbatch nightly_reg.sbatch",
      },
      {
        id: "login-42108",
        source: "login",
        job_id: null,
        pid: 42108,
        user: "alice",
        node: "login-1",
        partition: "login",
        state: "RUNNING",
        reason: null,
        tool_category: "VCS 编译",
        name: "vcs1",
        summary: "vcs1 -full64 -sverilog -f filelist.f",
        cores: 4.0,
        cpu_percent: 400.0,
        mem_mb: 4096.0,
        mem_rss_mb: 4096.0,
        mem_is_default_min: false,
        mem_label: "4.0 GB (RSS)",
        elapsed_sec: 600 + state.demoTick * 30,
        elapsed_str: "00:10:00",
        time_limit_str: null,
        start_time: new Date(now - 600 * 1000).toISOString(),
        work_dir: "/home/alice/projects/soc_demo/build/vcs",
        command: "/opt/eda/synopsys/vcs/bin/vcs1 -full64 -sverilog -timescale=1ns/1ps -f filelist.f -o simv",
      },
      {
        id: "login-42315",
        source: "login",
        job_id: null,
        pid: 42315,
        user: "frank",
        node: "login-1",
        partition: "login",
        state: "RUNNING",
        reason: null,
        tool_category: "Verdi 波形",
        name: "verdi",
        summary: "verdi -ssf debug_wave.fsdb",
        cores: 2.0,
        cpu_percent: 200.0,
        mem_mb: 8192.0,
        mem_rss_mb: 8192.0,
        mem_is_default_min: false,
        mem_label: "8.0 GB (RSS)",
        elapsed_sec: 4200 + state.demoTick * 30,
        elapsed_str: "01:10:00",
        time_limit_str: null,
        start_time: new Date(now - 4200 * 1000).toISOString(),
        work_dir: "/home/frank/projects/soc_demo/waves",
        command: "/opt/eda/synopsys/verdi/bin/verdi -ssf debug_wave.fsdb -nologo",
      },
    ];

    const users = [
      {
        user: "evan",
        total_cores: 16.0,
        slurm_alloc_cores: 16,
        login_cpu_cores: 0.0,
        slurm_mem_alloc_mb: 16384.0,
        login_rss_mb: 0.0,
        total_mem_mb: 16384.0,
        slurm_running_count: 1,
        slurm_pending_count: 0,
        login_proc_count: 0,
        has_login_heavy_load: false,
        top_tools: ["VCS 仿真"],
      },
      {
        user: "bob",
        total_cores: 16.0,
        slurm_alloc_cores: 16,
        login_cpu_cores: 0.0,
        slurm_mem_alloc_mb: 49152.0,
        login_rss_mb: 0.0,
        total_mem_mb: 49152.0,
        slurm_running_count: 1,
        slurm_pending_count: 1,
        login_proc_count: 0,
        has_login_heavy_load: false,
        top_tools: ["VCS 仿真"],
      },
      {
        user: "alice",
        total_cores: 12.0,
        slurm_alloc_cores: 8,
        login_cpu_cores: 4.0,
        slurm_mem_alloc_mb: 32768.0,
        login_rss_mb: 4096.0,
        total_mem_mb: 36864.0,
        slurm_running_count: 1,
        slurm_pending_count: 0,
        login_proc_count: 2,
        has_login_heavy_load: true,
        top_tools: ["DC 综合", "VCS 编译"],
      },
      {
        user: "charlie",
        total_cores: 12.0,
        slurm_alloc_cores: 12,
        login_cpu_cores: 0.0,
        slurm_mem_alloc_mb: 65536.0,
        login_rss_mb: 0.0,
        total_mem_mb: 65536.0,
        slurm_running_count: 1,
        slurm_pending_count: 1,
        login_proc_count: 0,
        has_login_heavy_load: false,
        top_tools: ["PrimeTime", "DC 综合"],
      },
      {
        user: "diana",
        total_cores: 8.0,
        slurm_alloc_cores: 8,
        login_cpu_cores: 0.0,
        slurm_mem_alloc_mb: 1.0,
        login_rss_mb: 0.0,
        total_mem_mb: 1.0,
        slurm_running_count: 1,
        slurm_pending_count: 0,
        login_proc_count: 0,
        has_login_heavy_load: false,
        top_tools: ["SpyGlass Lint"],
      },
      {
        user: "frank",
        total_cores: 2.0,
        slurm_alloc_cores: 0,
        login_cpu_cores: 2.0,
        slurm_mem_alloc_mb: 0.0,
        login_rss_mb: 8192.0,
        total_mem_mb: 8192.0,
        slurm_running_count: 0,
        slurm_pending_count: 0,
        login_proc_count: 1,
        has_login_heavy_load: false,
        top_tools: ["Verdi 波形"],
      },
    ];

    const snapshot = {
      ok: true,
      collected_at: new Date(now).toISOString(),
      collected_epoch_ms: now,
      poll_interval_sec: 30,
      collection_duration_ms: Math.round(320 + Math.abs(jitter) * 120),
      source: "demo:cluster",
      stale: false,
      error: null,
      cluster_summary: {
        compute_cpu_total: 64,
        compute_cpu_alloc: computeAlloc,
        compute_cpu_free: computeFree,
        compute_cpu_load: computeLoad,
        recommended_job_cores: recCores,
        compute_mem_total_mb: computeMemTotal,
        compute_mem_alloc_mb: computeMemAlloc,
        compute_mem_unalloc_mb: computeMemTotal - computeMemAlloc,
        compute_mem_free_mb: computeMemFree,
        slurm_running_jobs: 5,
        slurm_pending_jobs: 2,
        login_cpu_total: 16,
        login_cpu_load_1m: loginLoad1m,
        login_cpu_used_cores: loginUsedCores,
        login_mem_total_mb: loginMemTotal,
        login_mem_used_mb: loginMemUsed,
        login_mem_available_mb: loginMemTotal - loginMemUsed,
        active_users_count: users.length,
      },
      nodes: [
        {
          name: "compute-1",
          role: "compute",
          partition: "compute",
          state: computeFree === 0 ? "ALLOCATED" : "MIXED",
          cpu_total: 64,
          cpu_used_or_alloc: computeAlloc,
          cpu_free: computeFree,
          cpu_load_1m: computeLoad,
          cpu_load_5m: null,
          cpu_load_15m: null,
          mem_total_mb: computeMemTotal,
          mem_used_or_alloc_mb: computeMemAlloc,
          mem_available_or_unalloc_mb: computeMemTotal - computeMemAlloc,
          mem_os_free_mb: computeMemFree,
          uptime: "Boot 2026-01-15T09:00:00",
        },
        {
          name: "login-1",
          role: "login",
          partition: "login",
          state: "ONLINE",
          cpu_total: 16,
          cpu_used_or_alloc: loginUsedCores,
          cpu_free: Number((16 - loginUsedCores).toFixed(1)),
          cpu_load_1m: loginLoad1m,
          cpu_load_5m: 12.40,
          cpu_load_15m: 11.80,
          mem_total_mb: loginMemTotal,
          mem_used_or_alloc_mb: loginMemUsed,
          mem_available_or_unalloc_mb: loginMemTotal - loginMemUsed,
          mem_os_free_mb: 8192,
          uptime: "42d 08h",
        },
      ],
      users,
      tasks,
    };

    // Initialize or append demo history points
    if (state.demoHistory.length === 0) {
      for (let i = 15; i >= 1; i--) {
        const ts = now - i * 30 * 1000;
        const w = Math.sin(i * 0.45);
        const cAlloc = Math.min(64, Math.max(46, Math.round(56 + w * 5)));
        const lCores = Number((8.0 + Math.cos(i * 0.5) * 3.0).toFixed(1));
        state.demoHistory.push({
          collected_at: new Date(ts).toISOString(),
          collected_epoch_ms: ts,
          compute_cpu_alloc: cAlloc,
          compute_cpu_total: 64,
          compute_cpu_load: Number((cAlloc - 0.5 + w).toFixed(2)),
          compute_mem_alloc_mb: Math.round(155648 + w * 12288),
          compute_mem_total_mb: computeMemTotal,
          login_cpu_load_1m: Number((lCores + 2.2).toFixed(2)),
          login_cpu_used_cores: lCores,
          login_cpu_total: 16,
          login_mem_used_mb: Math.round(69632 + w * 4096),
          login_mem_total_mb: loginMemTotal,
          slurm_running_jobs: 5,
          slurm_pending_jobs: i % 3 === 0 ? 2 : 1,
        });
      }
    }

    state.demoHistory.push({
      collected_at: snapshot.collected_at,
      collected_epoch_ms: now,
      compute_cpu_alloc: computeAlloc,
      compute_cpu_total: 64,
      compute_cpu_load: computeLoad,
      compute_mem_alloc_mb: computeMemAlloc,
      compute_mem_total_mb: computeMemTotal,
      login_cpu_load_1m: loginLoad1m,
      login_cpu_used_cores: loginUsedCores,
      login_cpu_total: 16,
      login_mem_used_mb: loginMemUsed,
      login_mem_total_mb: loginMemTotal,
      slurm_running_jobs: 5,
      slurm_pending_jobs: 2,
    });
    if (state.demoHistory.length > 120) {
      state.demoHistory.shift();
    }

    return {
      snapshot,
      history: {
        ok: true,
        poll_interval_sec: 30,
        points: state.demoHistory.slice(),
      },
    };
  }

  // =========================================================================
  // Networking & Refresh Lifecycle
  // =========================================================================
  async function fetchJson(path, options = {}) {
    const url = `${state.apiBase}${path}`;
    const res = await fetch(url, {
      cache: "no-store",
      ...options,
      headers: {
        Accept: "application/json",
        ...(options.headers || {}),
      },
    });
    let data = null;
    try {
      data = await res.json();
    } catch (_err) {
      data = null;
    }
    if (!res.ok) {
      const serverErr = data && data.error ? String(data.error) : `HTTP ${res.status} ${res.statusText}`;
      const err = new Error(serverErr);
      err.payload = data;
      throw err;
    }
    return data;
  }

  function hasUsableSnapshotData(snap) {
    if (!snap || typeof snap !== "object") return false;
    return Boolean(
      snap.ok === true ||
      (Array.isArray(snap.nodes) && snap.nodes.length > 0)
    );
  }

  async function loadData({ manual = false } = {}) {
    if (state.inFlight) return;
    state.inFlight = true;
    setRefreshLoadingUI(true);

    try {
      let snapshotData = null;
      let historyData = null;

      if (state.demoMode) {
        const demo = buildDemoPayload();
        snapshotData = demo.snapshot;
        historyData = demo.history;
      } else if (manual) {
        snapshotData = await fetchJson("/api/refresh", { method: "POST" });
        try {
          historyData = await fetchJson("/api/history");
        } catch (_histErr) {
          historyData = null;
        }
      } else {
        const [snapRes, histRes] = await Promise.allSettled([
          fetchJson("/api/snapshot"),
          fetchJson("/api/history"),
        ]);
        if (snapRes.status === "fulfilled") {
          snapshotData = snapRes.value;
        } else {
          throw snapRes.reason;
        }
        if (histRes.status === "fulfilled") {
          historyData = histRes.value;
        }
      }

      // Process poll interval
      const nextInterval = safeNum(
        snapshotData && snapshotData.poll_interval_sec,
        safeNum(historyData && historyData.poll_interval_sec, state.pollIntervalSec)
      );
      if (nextInterval >= 5) {
        state.pollIntervalSec = Math.round(nextInterval);
      }

      // Evaluate health / stale flags
      const snapOk = snapshotData && snapshotData.ok !== false;
      const snapStale = Boolean(snapshotData && snapshotData.stale === true);
      const snapError = snapshotData && snapshotData.error ? String(snapshotData.error) : "";

      state.hasError = !snapOk;
      state.isStale = snapStale;
      state.errorMessage = snapError || (!snapOk ? "后端采集返回异常状态" : "");

      // Preserve last valid data if response has no usable data
      if (hasUsableSnapshotData(snapshotData)) {
        state.lastValidSnapshot = snapshotData;
      }

      if (historyData && Array.isArray(historyData.points)) {
        state.historyPoints = historyData.points;
      }

      renderAll();
      if (manual && snapOk && !snapStale) {
        showToast("已触发实时采集并更新数据");
      }
    } catch (err) {
      const fallbackPayload = err && err.payload;
      if (hasUsableSnapshotData(fallbackPayload)) {
        state.lastValidSnapshot = fallbackPayload;
      }
      state.hasError = true;
      state.isStale = true;
      state.errorMessage = err && err.message ? String(err.message) : "无法连接到监控后端服务";
      renderAll();
    } finally {
      state.inFlight = false;
      state.lastFetchCompletedAt = Date.now();
      resetCountdown();
      setRefreshLoadingUI(false);
    }
  }

  function setRefreshLoadingUI(loading) {
    if (dom["btn-refresh"]) dom["btn-refresh"].disabled = loading;
    if (dom["btn-alert-retry"]) dom["btn-alert-retry"].disabled = loading;
    if (dom["icon-refresh"]) dom["icon-refresh"].classList.toggle("spin", loading);
    if (dom["btn-refresh-label"]) {
      dom["btn-refresh-label"].textContent = loading ? "采集中..." : "立即刷新";
    }
  }

  function resetCountdown() {
    state.nextRefreshAt = Date.now() + state.pollIntervalSec * 1000;
    updateCountdownUI();
  }

  function updateCountdownUI() {
    if (!dom["countdown-text"] || !dom["countdown-ring-arc"]) return;
    if (state.paused) {
      dom["countdown-box"].classList.add("paused");
      dom["countdown-text"].textContent = "自动刷新已暂停";
      dom["countdown-ring-arc"].style.strokeDashoffset = String(RING_CIRCUMFERENCE);
      return;
    }

    dom["countdown-box"].classList.remove("paused");
    const remainMs = Math.max(0, state.nextRefreshAt - Date.now());
    const remainSec = Math.ceil(remainMs / 1000);
    dom["countdown-text"].textContent = state.inFlight
      ? "正在刷新..."
      : `下次刷新: ${remainSec}s`;

    const ratio = Math.min(1, Math.max(0, remainMs / (state.pollIntervalSec * 1000)));
    const offset = RING_CIRCUMFERENCE * (1 - ratio);
    dom["countdown-ring-arc"].style.strokeDashoffset = offset.toFixed(2);
  }

  function startScheduler() {
    setInterval(() => {
      updateCountdownUI();
      if (state.paused || state.inFlight) return;
      if (document.visibilityState === "hidden") return;
      if (Date.now() >= state.nextRefreshAt) {
        loadData({ manual: false });
      }
    }, 500);

    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState !== "visible") return;
      if (state.paused || state.inFlight) return;
      const elapsed = Date.now() - state.lastFetchCompletedAt;
      if (elapsed >= state.pollIntervalSec * 1000) {
        loadData({ manual: false });
      } else {
        updateCountdownUI();
      }
    });
  }

  // =========================================================================
  // Client Session Heartbeat & Leave Notification
  // =========================================================================
  function generateClientId() {
    try {
      if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
        return crypto.randomUUID();
      }
    } catch (_err) {
      // Fallback to timestamp + random hex string
    }
    const tsHex = Date.now().toString(16);
    let randHex = "";
    while (tsHex.length + randHex.length < 24) {
      randHex += Math.floor(Math.random() * 0x100000000)
        .toString(16)
        .padStart(8, "0");
    }
    return (tsHex + randHex).slice(0, 24);
  }

  const clientId = generateClientId();
  let hasLeft = false;
  let heartbeatTimer = null;

  async function sendHeartbeat() {
    if (state.demoMode) return;
    try {
      await fetch(`${state.apiBase}/api/heartbeat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ client_id: clientId }),
        cache: "no-store",
      });
    } catch (_err) {
      // Silently ignore heartbeat errors so the alert banner is not polluted
    }
  }

  function sendLeave() {
    if (state.demoMode || hasLeft) return;
    hasLeft = true;

    const url = `${state.apiBase}/api/client_leave`;
    const payload = JSON.stringify({ client_id: clientId });

    try {
      if (typeof navigator !== "undefined" && typeof navigator.sendBeacon === "function") {
        const blob = new Blob([payload], { type: "application/json" });
        if (navigator.sendBeacon(url, blob)) {
          return;
        }
      }
    } catch (_err) {
      // Fall back to keepalive fetch below
    }

    try {
      fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: payload,
        keepalive: true,
      }).catch(() => {});
    } catch (_err2) {
      // Silently ignore unload errors
    }
  }

  function startClientSession() {
    if (state.demoMode) return;

    hasLeft = false;
    sendHeartbeat();

    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
    }
    heartbeatTimer = setInterval(() => {
      sendHeartbeat();
    }, HEARTBEAT_INTERVAL_MS);

    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") {
        hasLeft = false;
        sendHeartbeat();
      }
    });

    window.addEventListener("pageshow", () => {
      hasLeft = false;
      sendHeartbeat();
    });

    window.addEventListener("pagehide", sendLeave);
    window.addEventListener("beforeunload", sendLeave);
  }

  // =========================================================================
  // Render Topbar & Alert Banner
  // =========================================================================
  function renderTopbarAndAlert() {
    const snap = state.lastValidSnapshot;

    if (dom["demo-badge"]) {
      dom["demo-badge"].classList.toggle("hidden", !state.demoMode);
    }

    const sourceText = snap && snap.source ? snap.source : (state.apiBase || "同源后端");
    dom["source-badge"].textContent = sourceText;

    if (snap) {
      dom["collected-at"].textContent = fmtClockTime(
        snap.collected_epoch_ms ?? snap.collected_at,
        true
      );
      dom["collected-at"].title = fmtDateTime(snap.collected_epoch_ms ?? snap.collected_at);
      dom["collection-duration"].textContent = hasNum(snap.collection_duration_ms)
        ? `${Math.round(Number(snap.collection_duration_ms))} ms`
        : "-- ms";
    }

    // Health badge
    const badge = dom["health-badge"];
    badge.className = "health-badge";
    if (state.hasError && !snap) {
      badge.classList.add("health-error");
      dom["health-text"].textContent = "连接失败 / SSH 异常";
    } else if (state.hasError || state.isStale) {
      badge.classList.add(state.hasError ? "health-error" : "health-stale");
      dom["health-text"].textContent = "缓存回退 / SSH 异常";
    } else if (state.paused) {
      badge.classList.add("health-paused");
      dom["health-text"].textContent = "自动刷新已暂停";
    } else if (snap) {
      badge.classList.add("health-ok");
      dom["health-text"].textContent = "实时正常";
    } else {
      badge.classList.add("health-loading");
      dom["health-text"].textContent = "正在连接...";
    }

    // Alert banner
    const showAlert = state.hasError || state.isStale;
    dom["alert-banner"].classList.toggle("hidden", !showAlert);
    dom["alert-banner"].classList.toggle("is-error", state.hasError);
    if (showAlert) {
      dom["alert-title"].textContent = state.hasError
        ? "采集异常（已保留上次有效数据）"
        : "当前展示缓存回退数据";
      const detailText = state.errorMessage
        ? state.errorMessage
        : "SSH 采样超时或后端返回过期缓存，页面保留最近一次有效快照。";
      dom["alert-detail"].textContent = detailText;
    }
  }

  // =========================================================================
  // Render Node Overview Cards (compute-1 & login-1)
  // =========================================================================
  function renderNodeCards() {
    const snap = state.lastValidSnapshot;
    if (!snap) return;

    const summary = snap.cluster_summary || {};
    const nodes = Array.isArray(snap.nodes) ? snap.nodes : [];
    const users = Array.isArray(snap.users) ? snap.users : [];
    const tasks = Array.isArray(snap.tasks) ? snap.tasks : [];

    const computeNode =
      nodes.find((n) => n && n.role === "compute") ||
      nodes.find((n) => n && String(n.name || "").includes("compute")) ||
      {};
    const loginNode =
      nodes.find((n) => n && n.role === "login") ||
      nodes.find((n) => n && String(n.name || "").includes("login")) ||
      {};

    // --- Compute Card ---
    const cName = safeStr(computeNode.name, "compute-1");
    const cState = safeStr(computeNode.state, "UNKNOWN");
    const cCpuTotal = safeNum(summary.compute_cpu_total, safeNum(computeNode.cpu_total, 0));
    const cCpuAlloc = safeNum(summary.compute_cpu_alloc, safeNum(computeNode.cpu_used_or_alloc, 0));
    const cCpuFree = hasNum(summary.compute_cpu_free)
      ? safeNum(summary.compute_cpu_free)
      : Math.max(0, cCpuTotal - cCpuAlloc);
    const cCpuLoad = hasNum(summary.compute_cpu_load)
      ? summary.compute_cpu_load
      : computeNode.cpu_load_1m;
    const recCores = hasNum(summary.recommended_job_cores)
      ? safeNum(summary.recommended_job_cores)
      : Math.floor(Math.max(0, cCpuFree) * 0.4);

    const cCpuPct = calcPct(cCpuAlloc, cCpuTotal);
    const cCpuLevel = cCpuFree <= 2 || cCpuPct >= 95 ? "crit" : (cCpuFree <= 6 || cCpuPct >= 80 ? "warn" : "ok");

    dom["compute-node-name"].textContent = cName;
    dom["compute-uptime"].textContent = safeStr(computeNode.uptime, "分区: " + safeStr(computeNode.partition, "compute"));
    dom["compute-state-badge"].textContent = cState;
    dom["compute-state-badge"].className = `status-pill ${getNodeStateClass(cState)}`;

    dom["compute-cpu-alloc"].textContent = fmtCores(cCpuAlloc);
    dom["compute-cpu-total"].textContent = fmtCores(cCpuTotal);
    dom["compute-cpu-pct"].textContent = `${cCpuPct.toFixed(0)}%`;
    dom["compute-cpu-pct"].className = `pct-tag${cCpuLevel !== "ok" ? " level-" + cCpuLevel : ""}`;

    dom["compute-cpu-bar"].style.width = `${Math.min(100, cCpuPct).toFixed(1)}%`;
    dom["compute-cpu-bar"].className = `progress-fill ${
      cCpuLevel === "crit" ? "fill-rose" : cCpuLevel === "warn" ? "fill-amber" : "fill-nv-green"
    }`;

    dom["compute-cpu-free"].textContent = `${fmtCores(cCpuFree)} 核`;
    dom["compute-free-stat"].className = `mini-stat${cCpuLevel !== "ok" ? " level-" + cCpuLevel : ""}`;
    dom["compute-cpu-load"].textContent = fmtNum(cCpuLoad, 2);
    dom["compute-rec-cores"].textContent = `${fmtCores(recCores)} 核`;

    // Compute Memory
    const cMemTotal = safeNum(summary.compute_mem_total_mb, safeNum(computeNode.mem_total_mb, 0));
    const cMemAlloc = safeNum(summary.compute_mem_alloc_mb, safeNum(computeNode.mem_used_or_alloc_mb, 0));
    const cMemUnalloc = hasNum(summary.compute_mem_unalloc_mb)
      ? safeNum(summary.compute_mem_unalloc_mb)
      : safeNum(computeNode.mem_available_or_unalloc_mb, Math.max(0, cMemTotal - cMemAlloc));
    const cMemFree = hasNum(summary.compute_mem_free_mb)
      ? safeNum(summary.compute_mem_free_mb)
      : computeNode.mem_os_free_mb;

    const cMemPct = calcPct(cMemAlloc, cMemTotal);
    dom["compute-mem-alloc"].textContent = fmtGB(cMemAlloc);
    dom["compute-mem-total"].textContent = fmtGB(cMemTotal);
    dom["compute-mem-pct"].textContent = `${cMemPct.toFixed(0)}%`;
    dom["compute-mem-pct"].className = `pct-tag${cMemPct >= 90 ? " level-crit" : cMemPct >= 75 ? " level-warn" : ""}`;
    dom["compute-mem-bar"].style.width = `${Math.min(100, cMemPct).toFixed(1)}%`;
    dom["compute-mem-bar"].className = `progress-fill ${
      cMemPct >= 90 ? "fill-rose" : cMemPct >= 80 ? "fill-amber" : "fill-teal"
    }`;
    dom["compute-mem-unalloc"].textContent = `${fmtGB(cMemUnalloc)} GB`;
    dom["compute-mem-free"].textContent = hasNum(cMemFree) ? `${fmtGB(cMemFree)} GB` : "-- GB";

    const freeMemLow = hasNum(cMemFree) && Number(cMemFree) < COMPUTE_FREE_MEM_WARN_MB;
    const freeMemCrit = hasNum(cMemFree) && Number(cMemFree) < 16 * 1024;
    dom["compute-mem-free-chip"].className = `mem-chip${
      freeMemCrit ? " level-crit" : freeMemLow ? " level-warn" : ""
    }`;

    // Queue counts
    const runningJobs = hasNum(summary.slurm_running_jobs)
      ? safeNum(summary.slurm_running_jobs)
      : tasks.filter((t) => t && t.source === "slurm" && String(t.state || "").toUpperCase() === "RUNNING").length;
    const pendingJobs = hasNum(summary.slurm_pending_jobs)
      ? safeNum(summary.slurm_pending_jobs)
      : tasks.filter((t) => t && t.source === "slurm" && String(t.state || "").toUpperCase() === "PENDING").length;
    const activeUsers = hasNum(summary.active_users_count) ? safeNum(summary.active_users_count) : users.length;

    dom["slurm-running-jobs"].textContent = String(runningJobs);
    dom["slurm-pending-jobs"].textContent = String(pendingJobs);
    dom["active-users-count"].textContent = String(activeUsers);

    // --- Login Card ---
    const lName = safeStr(loginNode.name, "login-1");
    const lState = safeStr(loginNode.state, "ONLINE");
    const lCpuTotal = safeNum(summary.login_cpu_total, safeNum(loginNode.cpu_total, 0));
    const lCpuUsed = safeNum(summary.login_cpu_used_cores, safeNum(loginNode.cpu_used_or_alloc, 0));
    const lLoad1m = hasNum(summary.login_cpu_load_1m) ? summary.login_cpu_load_1m : loginNode.cpu_load_1m;
    const lLoad5m = loginNode.cpu_load_5m;
    const lLoad15m = loginNode.cpu_load_15m;
    const lCpuPct = calcPct(lCpuUsed, lCpuTotal);

    const heavyUsersCount = users.filter((u) => u && u.has_login_heavy_load).length;
    const loginTaskCount = tasks.filter((t) => t && t.source === "login").length;
    const isLoginHeavy =
      heavyUsersCount > 0 ||
      lCpuPct >= 65 ||
      (lCpuTotal > 0 && safeNum(lLoad1m, 0) >= lCpuTotal * 0.75);

    dom["login-node-name"].textContent = lName;
    dom["login-uptime"].textContent = safeStr(loginNode.uptime, "登录交互节点");
    dom["login-state-badge"].textContent = lState;
    dom["login-state-badge"].className = `status-pill ${getNodeStateClass(lState)}`;
    dom["login-heavy-warning"].classList.toggle("hidden", !isLoginHeavy);

    dom["login-cpu-used"].textContent = fmtNum(lCpuUsed, 1);
    dom["login-cpu-total"].textContent = fmtCores(lCpuTotal);
    dom["login-cpu-pct"].textContent = `${lCpuPct.toFixed(0)}%`;
    const lCpuLevel = lCpuPct >= 85 ? "crit" : (lCpuPct >= 60 ? "warn" : "ok");
    dom["login-cpu-pct"].className = `pct-tag${lCpuLevel !== "ok" ? " level-" + lCpuLevel : ""}`;
    dom["login-cpu-bar"].style.width = `${Math.min(100, lCpuPct).toFixed(1)}%`;
    dom["login-cpu-bar"].className = `progress-fill ${
      lCpuLevel === "crit" ? "fill-rose" : lCpuLevel === "warn" ? "fill-amber" : "fill-nv-green"
    }`;

    dom["login-load-1m"].textContent = fmtNum(lLoad1m, 2);
    dom["login-load-5m"].textContent = fmtNum(lLoad5m, 2);
    dom["login-load-15m"].textContent = fmtNum(lLoad15m, 2);
    const lLoadHigh = lCpuTotal > 0 && safeNum(lLoad1m, 0) >= lCpuTotal * 0.85;
    dom["login-load-1m-stat"].className = `mini-stat${lLoadHigh ? " level-warn" : ""}`;

    // Login Memory
    const lMemTotal = safeNum(summary.login_mem_total_mb, safeNum(loginNode.mem_total_mb, 0));
    const lMemUsed = safeNum(summary.login_mem_used_mb, safeNum(loginNode.mem_used_or_alloc_mb, 0));
    const lMemAvail = hasNum(summary.login_mem_available_mb)
      ? safeNum(summary.login_mem_available_mb)
      : safeNum(loginNode.mem_available_or_unalloc_mb, Math.max(0, lMemTotal - lMemUsed));
    const lMemOsFree = loginNode.mem_os_free_mb;
    const lMemPct = calcPct(lMemUsed, lMemTotal);

    dom["login-mem-used"].textContent = fmtGB(lMemUsed);
    dom["login-mem-total"].textContent = fmtGB(lMemTotal);
    dom["login-mem-pct"].textContent = `${lMemPct.toFixed(0)}%`;
    dom["login-mem-pct"].className = `pct-tag${lMemPct >= 88 ? " level-crit" : lMemPct >= 75 ? " level-warn" : ""}`;
    dom["login-mem-bar"].style.width = `${Math.min(100, lMemPct).toFixed(1)}%`;
    dom["login-mem-bar"].className = `progress-fill ${
      lMemPct >= 88 ? "fill-rose" : lMemPct >= 75 ? "fill-amber" : "fill-emerald"
    }`;
    dom["login-mem-avail"].textContent = `${fmtGB(lMemAvail)} GB`;
    dom["login-mem-os-free"].textContent = hasNum(lMemOsFree) ? `${fmtGB(lMemOsFree)} GB` : "-- GB";
    dom["login-mem-avail-chip"].className = `mem-chip${
      lMemAvail < LOGIN_AVAIL_MEM_WARN_MB ? " level-warn" : ""
    }`;

    dom["login-task-count"].textContent = String(loginTaskCount);
    dom["login-heavy-users-count"].textContent = String(heavyUsersCount);
  }

  // =========================================================================
  // Render Historical Trend Chart (Native SVG)
  // =========================================================================
  function getCssColor(varName, fallback) {
    const val = getComputedStyle(document.documentElement).getPropertyValue(varName).trim();
    return val || fallback;
  }

  function renderTrendChart() {
    const points = Array.isArray(state.historyPoints) ? state.historyPoints : [];
    const svg = dom["trend-svg"];
    const emptyEl = dom["chart-empty"];

    dom["history-point-count"].textContent = `${points.length} 个采样点`;

    if (points.length === 0) {
      svg.innerHTML = "";
      emptyEl.classList.remove("hidden");
      dom["history-time-range"].textContent = "等待历史采样数据...";
      dom["chart-tooltip"].classList.add("hidden");
      state.chartLayout = null;
      return;
    }

    emptyEl.classList.add("hidden");
    const firstTs = points[0].collected_epoch_ms ?? points[0].collected_at;
    const lastTs = points[points.length - 1].collected_epoch_ms ?? points[points.length - 1].collected_at;
    dom["history-time-range"].textContent =
      points.length === 1
        ? `当前 1 个采样点 · ${fmtClockTime(firstTs, true)}`
        : `${fmtClockTime(firstTs, true)} — ${fmtClockTime(lastTs, true)}`;

    const stageW = dom["chart-stage"] ? Math.round(dom["chart-stage"].clientWidth) : 640;
    const stageH = dom["chart-stage"] ? Math.round(dom["chart-stage"].clientHeight) : 236;
    const W = Math.max(320, stageW || 640);
    const H = Math.max(210, stageH || 236);
    svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
    const pad = { top: 20, right: 20, bottom: 32, left: 48 };
    const plotW = W - pad.left - pad.right;
    const plotH = H - pad.top - pad.bottom;

    // Determine Y max (at least 100%, auto-expand if login CPU spikes > 100%)
    let maxVal = 100;
    for (const s of SERIES_CONFIG) {
      if (!state.visibleSeries[s.key]) continue;
      for (const p of points) {
        const v = s.getPct(p);
        if (v > maxVal) maxVal = v;
      }
    }
    const yMax = maxVal <= 100 ? 100 : Math.ceil(maxVal / 25) * 25;

    const xAt = (idx) => {
      if (points.length === 1) return pad.left + plotW / 2;
      return pad.left + (idx / (points.length - 1)) * plotW;
    };
    const yAt = (val) => {
      const clamped = Math.max(0, Math.min(yMax, val));
      return pad.top + plotH - (clamped / yMax) * plotH;
    };

    const gridColor = getCssColor("--border-subtle", "#DFE5DC");
    const textMuted = getCssColor("--text-muted", "#5B6472");
    const surfaceBg = getCssColor("--bg-surface", "#FFFFFF");
    const svgFont = "Segoe UI Variable Text, Noto Sans SC, sans-serif";

    let parts = [];

    // Defs for subtle area gradient under compute_cpu
    const nvGreenColor = getCssColor("--nv-green-line", "#68A800");
    parts.push(`
      <defs>
        <linearGradient id="grad-compute-cpu" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="${escapeHtml(nvGreenColor)}" stop-opacity="0.18"></stop>
          <stop offset="100%" stop-color="${escapeHtml(nvGreenColor)}" stop-opacity="0.0"></stop>
        </linearGradient>
      </defs>
    `);

    // Horizontal Grid & Y Labels
    const yTicks = 4;
    for (let i = 0; i <= yTicks; i++) {
      const val = Math.round((yMax / yTicks) * i);
      const y = yAt(val);
      const yCrisp = Math.round(y) + 0.5;
      const dashed = i > 0 && i < yTicks ? ' stroke-dasharray="3 4"' : "";
      parts.push(
        `<line x1="${pad.left}" y1="${yCrisp}" x2="${W - pad.right}" y2="${yCrisp}" stroke="${escapeHtml(gridColor)}" stroke-width="1"${dashed}></line>`
      );
      parts.push(
        `<text x="${Math.round(pad.left - 8)}" y="${Math.round(y + 4)}" text-anchor="end" fill="${escapeHtml(textMuted)}" font-size="12" font-family="${svgFont}">${val}%</text>`
      );
    }

    // X-Axis Time Labels
    const labelIndices = [];
    if (points.length === 1) {
      labelIndices.push(0);
    } else {
      const maxLabels = Math.min(5, points.length);
      for (let i = 0; i < maxLabels; i++) {
        const idx = Math.round((i / (maxLabels - 1)) * (points.length - 1));
        if (!labelIndices.includes(idx)) labelIndices.push(idx);
      }
    }
    for (const idx of labelIndices) {
      const x = xAt(idx);
      const ts = points[idx].collected_epoch_ms ?? points[idx].collected_at;
      const anchor =
        points.length === 1
          ? "middle"
          : idx === 0
            ? "start"
            : idx === points.length - 1
              ? "end"
              : "middle";
      parts.push(
        `<text x="${Math.round(x)}" y="${Math.round(H - 9)}" text-anchor="${anchor}" fill="${escapeHtml(textMuted)}" font-size="12" font-family="${svgFont}">${escapeHtml(fmtClockTime(ts, points.length <= 6))}</text>`
      );
    }

    // Draw Series
    for (const s of SERIES_CONFIG) {
      if (!state.visibleSeries[s.key]) continue;
      const color = getCssColor(s.colorVar, s.fallbackColor);

      if (points.length === 1) {
        const pct = s.getPct(points[0]);
        const cx = xAt(0);
        const cy = yAt(pct);
        parts.push(
          `<line x1="${pad.left}" y1="${cy.toFixed(1)}" x2="${W - pad.right}" y2="${cy.toFixed(1)}" stroke="${escapeHtml(color)}" stroke-width="1.3" stroke-dasharray="5 5" opacity="0.65"></line>`
        );
        parts.push(
          `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="4.5" fill="${escapeHtml(color)}" stroke="${escapeHtml(surfaceBg)}" stroke-width="1.8"></circle>`
        );
      } else {
        const coords = points.map((p, idx) => `${xAt(idx).toFixed(1)},${yAt(s.getPct(p)).toFixed(1)}`);
        if (s.key === "compute_cpu") {
          const areaPath = `M ${xAt(0).toFixed(1)},${yAt(0).toFixed(1)} L ${coords.join(" L ")} L ${xAt(points.length - 1).toFixed(1)},${yAt(0).toFixed(1)} Z`;
          parts.push(`<path d="${areaPath}" fill="url(#grad-compute-cpu)"></path>`);
        }
        parts.push(
          `<polyline fill="none" stroke="${escapeHtml(color)}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" points="${coords.join(" ")}"></polyline>`
        );
        // Latest point dot
        const lastIdx = points.length - 1;
        parts.push(
          `<circle cx="${xAt(lastIdx).toFixed(1)}" cy="${yAt(s.getPct(points[lastIdx])).toFixed(1)}" r="3.2" fill="${escapeHtml(color)}" stroke="${escapeHtml(surfaceBg)}" stroke-width="1.5"></circle>`
        );
      }
    }

    // Hover Crosshair & Active Dots
    if (state.chartHoverIndex >= 0 && state.chartHoverIndex < points.length) {
      const idx = state.chartHoverIndex;
      const hx = xAt(idx);
      parts.push(
        `<line x1="${hx.toFixed(1)}" y1="${pad.top}" x2="${hx.toFixed(1)}" y2="${pad.top + plotH}" stroke="${escapeHtml(textMuted)}" stroke-width="1" stroke-dasharray="3 3"></line>`
      );
      for (const s of SERIES_CONFIG) {
        if (!state.visibleSeries[s.key]) continue;
        const color = getCssColor(s.colorVar, s.fallbackColor);
        const hy = yAt(s.getPct(points[idx]));
        parts.push(
          `<circle cx="${hx.toFixed(1)}" cy="${hy.toFixed(1)}" r="4.8" fill="${escapeHtml(color)}" stroke="${escapeHtml(surfaceBg)}" stroke-width="2"></circle>`
        );
      }
    }

    svg.innerHTML = parts.join("");
    state.chartLayout = { W, H, pad, plotW, plotH, count: points.length };
  }

  function handleChartMouseMove(ev) {
    const points = state.historyPoints;
    if (!points || points.length === 0 || !state.chartLayout) return;

    const stageRect = dom["chart-stage"].getBoundingClientRect();
    const relX = ev.clientX - stageRect.left;
    const { W, pad, plotW } = state.chartLayout;
    const svgX = (relX / Math.max(1, stageRect.width)) * W;

    let idx = 0;
    if (points.length > 1) {
      const frac = Math.min(1, Math.max(0, (svgX - pad.left) / Math.max(1, plotW)));
      idx = Math.round(frac * (points.length - 1));
    }

    if (state.chartHoverIndex !== idx) {
      state.chartHoverIndex = idx;
      renderTrendChart();
    }

    const pt = points[idx];
    const ts = pt.collected_epoch_ms ?? pt.collected_at;
    const rowsHtml = SERIES_CONFIG.filter((s) => state.visibleSeries[s.key])
      .map((s) => {
        const pct = s.getPct(pt);
        const color = getCssColor(s.colorVar, s.fallbackColor);
        return `
          <div class="tt-row">
            <span class="tt-label">
              <span class="legend-swatch" style="background:${escapeHtml(color)}"></span>
              ${escapeHtml(s.label)}
            </span>
            <span class="tt-val">${pct.toFixed(1)}%</span>
          </div>
          <div class="tt-row" style="margin-top:0;font-size:12px;color:var(--text-muted)">
            <span></span>
            <span class="num">${escapeHtml(s.getDetail(pt))}</span>
          </div>
        `;
      })
      .join("");

    const jobsSummary = `运行 ${safeNum(pt.slurm_running_jobs, 0)} / 排队 ${safeNum(pt.slurm_pending_jobs, 0)}`;
    dom["chart-tooltip"].innerHTML = `
      <div class="tt-time">
        <span>${escapeHtml(fmtClockTime(ts, true))}</span>
        <span style="font-weight:500;color:var(--text-secondary)">${escapeHtml(jobsSummary)}</span>
      </div>
      ${rowsHtml || '<div class="tt-row"><span class="tt-label">已隐藏全部曲线</span></div>'}
    `;
    dom["chart-tooltip"].classList.remove("hidden");

    // Smart tooltip positioning inside chart-stage
    const ttWidth = dom["chart-tooltip"].offsetWidth || 240;
    const ttHeight = dom["chart-tooltip"].offsetHeight || 140;
    const placeLeft = relX > stageRect.width * 0.56;
    const leftPx = placeLeft
      ? Math.max(8, relX - ttWidth - 14)
      : Math.min(stageRect.width - ttWidth - 8, relX + 14);
    const relY = ev.clientY - stageRect.top;
    const topPx = Math.max(8, Math.min(stageRect.height - ttHeight - 8, relY - ttHeight / 2));
    dom["chart-tooltip"].style.left = `${Math.round(leftPx)}px`;
    dom["chart-tooltip"].style.top = `${Math.round(topPx)}px`;
  }

  function handleChartMouseLeave() {
    if (state.chartHoverIndex !== -1) {
      state.chartHoverIndex = -1;
      renderTrendChart();
    }
    dom["chart-tooltip"].classList.add("hidden");
  }

  // =========================================================================
  // Render Users Resource Ranking Panel
  // =========================================================================
  function renderUsersPanel() {
    const snap = state.lastValidSnapshot;
    const rawUsers = snap && Array.isArray(snap.users) ? snap.users : [];
    dom["users-count-badge"].textContent = `${rawUsers.length} 人`;

    if (rawUsers.length === 0) {
      dom["users-list"].innerHTML = `<div class="empty-state">当前无活跃资源占用用户</div>`;
      return;
    }

    const sorted = rawUsers.slice().sort((a, b) => {
      if (state.userSortBy === "mem") {
        const diff = safeNum(b.total_mem_mb, 0) - safeNum(a.total_mem_mb, 0);
        if (diff !== 0) return diff;
      }
      const coreDiff = safeNum(b.total_cores, 0) - safeNum(a.total_cores, 0);
      if (coreDiff !== 0) return coreDiff;
      return String(a.user || "").localeCompare(String(b.user || ""));
    });

    const maxCores = Math.max(
      1,
      ...sorted.map((u) => Math.max(safeNum(u.total_cores, 0), safeNum(u.slurm_alloc_cores, 0) + safeNum(u.login_cpu_cores, 0)))
    );

    const html = sorted
      .map((u, index) => {
        const username = safeStr(u.user, "unknown");
        const isSelected = state.selectedUser === username;
        const slurmCores = safeNum(u.slurm_alloc_cores, 0);
        const loginCores = safeNum(u.login_cpu_cores, 0);
        const totalCores = hasNum(u.total_cores) ? safeNum(u.total_cores, 0) : slurmCores + loginCores;

        const slurmMem = safeNum(u.slurm_mem_alloc_mb, 0);
        const loginRss = safeNum(u.login_rss_mb, 0);
        const totalMem = hasNum(u.total_mem_mb) ? safeNum(u.total_mem_mb, 0) : slurmMem + loginRss;

        const slurmW = Math.min(100, (slurmCores / maxCores) * 100);
        const loginW = Math.min(100 - slurmW, (loginCores / maxCores) * 100);

        const barTitle = `Slurm 计算核: ${fmtCores(slurmCores)} 核 | 登录节点直跑核: ${fmtCores(loginCores)} 核`;
        const coreBreakdown =
          slurmCores > 0 && loginCores > 0
            ? `Slurm ${fmtCores(slurmCores)} + 登录 ${fmtCores(loginCores)}`
            : slurmCores > 0
              ? `Slurm ${fmtCores(slurmCores)} 核`
              : loginCores > 0
                ? `登录直跑 ${fmtCores(loginCores)} 核`
                : "仅排队 / 0 核";

        const memParts = [];
        if (slurmMem > 0) memParts.push(`Slurm ${fmtGB(slurmMem)} GB`);
        if (loginRss > 0) memParts.push(`RSS ${fmtGB(loginRss)} GB`);
        const memBreakdown = memParts.length > 0 ? memParts.join(" · ") : "0.0 GB";

        const tools = Array.isArray(u.top_tools) ? u.top_tools : [];
        const toolsHtml = tools
          .slice(0, 3)
          .map((t) => `<span class="tool-badge ${getToolBadgeClass(t)}">${escapeHtml(t)}</span>`)
          .join("");

        const heavyBadge = u.has_login_heavy_load
          ? `<span class="heavy-badge" title="该用户在登录节点占用较高 CPU 负载">登录节点重负载</span>`
          : "";

        return `
          <button
            type="button"
            class="user-card${isSelected ? " selected" : ""}"
            data-user="${escapeHtml(username)}"
            aria-pressed="${isSelected ? "true" : "false"}"
          >
            <div class="user-card-top">
              <div class="user-name-group">
                <span class="user-rank num">${index + 1}</span>
                <span class="user-name">${escapeHtml(username)}</span>
                ${heavyBadge}
              </div>
              <span class="user-cores-total num">${escapeHtml(fmtCores(totalCores))} 核</span>
            </div>

            <div class="stacked-bar" title="${escapeHtml(barTitle)}">
              ${slurmW > 0 ? `<div class="stacked-seg-slurm" style="width:${slurmW.toFixed(1)}%"></div>` : ""}
              ${loginW > 0 ? `<div class="stacked-seg-login" style="width:${loginW.toFixed(1)}%"></div>` : ""}
            </div>

            <div class="user-metrics-line">
              <span class="num">${escapeHtml(coreBreakdown)}</span>
              <span class="num" title="${escapeHtml(memBreakdown)}">内存 ${escapeHtml(fmtGB(totalMem))} GB</span>
            </div>

            <div class="user-card-bottom">
              <div class="user-counts num">
                <span>运行 ${safeNum(u.slurm_running_count, 0)}</span>
                <span>排队 ${safeNum(u.slurm_pending_count, 0)}</span>
                ${safeNum(u.login_proc_count, 0) > 0 ? `<span>登录进程 ${safeNum(u.login_proc_count, 0)}</span>` : ""}
              </div>
              <div class="user-tools">${toolsHtml}</div>
            </div>
          </button>
        `;
      })
      .join("");

    dom["users-list"].innerHTML = html;
  }

  // =========================================================================
  // Render Tasks Panel (Filters + Sortable Table + Expandable Drawers)
  // =========================================================================
  function getTaskUniqueKey(task, idx) {
    if (task && task.id) return String(task.id);
    if (task && task.source === "slurm" && task.job_id) return `slurm-${task.job_id}`;
    if (task && task.source === "login" && task.pid) return `login-${task.pid}`;
    return `task-idx-${idx}`;
  }

  function renderToolFilterPills(tasks) {
    const counts = new Map();
    for (const t of tasks) {
      const cat = safeStr(t && t.tool_category, "其他");
      counts.set(cat, (counts.get(cat) || 0) + 1);
    }

    if (state.selectedTool !== "all" && !counts.has(state.selectedTool)) {
      counts.set(state.selectedTool, 0);
    }

    const sortedCats = Array.from(counts.entries()).sort((a, b) => {
      if (b[1] !== a[1]) return b[1] - a[1];
      return a[0].localeCompare(b[0]);
    });

    const pills = [
      `<button type="button" class="tool-pill${state.selectedTool === "all" ? " active" : ""}" data-tool="all">全部工具 <span class="num">${tasks.length}</span></button>`,
    ];
    for (const [cat, cnt] of sortedCats) {
      const active = state.selectedTool === cat;
      pills.push(
        `<button type="button" class="tool-pill${active ? " active" : ""}" data-tool="${escapeHtml(cat)}">${escapeHtml(cat)} <span class="num">${cnt}</span></button>`
      );
    }
    dom["tool-filter-bar"].innerHTML = pills.join("");
  }

  function renderActiveFilterChips() {
    const chips = [];
    if (state.selectedUser) {
      chips.push(
        `<span class="filter-chip">用户: <strong class="num">${escapeHtml(state.selectedUser)}</strong><button type="button" data-clear-filter="user" aria-label="清除用户筛选">×</button></span>`
      );
    }
    if (state.activeTab !== "all") {
      const tabLabels = {
        slurm_running: "Slurm 运行中",
        slurm_pending: "Slurm 排队中",
        login: "登录节点直跑",
      };
      chips.push(
        `<span class="filter-chip">来源: ${escapeHtml(tabLabels[state.activeTab] || state.activeTab)}<button type="button" data-clear-filter="tab" aria-label="清除来源筛选">×</button></span>`
      );
    }
    if (state.selectedTool !== "all") {
      chips.push(
        `<span class="filter-chip">工具: ${escapeHtml(state.selectedTool)}<button type="button" data-clear-filter="tool" aria-label="清除工具筛选">×</button></span>`
      );
    }
    if (state.searchQuery.trim()) {
      chips.push(
        `<span class="filter-chip">关键词: ${escapeHtml(state.searchQuery.trim())}<button type="button" data-clear-filter="search" aria-label="清除关键词筛选">×</button></span>`
      );
    }

    dom["active-filters-bar"].classList.toggle("hidden", chips.length === 0);
    dom["active-filters-chips"].innerHTML = chips.join("");
  }

  function updateSortHeadersUI() {
    const ths = dom["tasks-table"].querySelectorAll("thead th.sortable");
    for (const th of ths) {
      const key = th.getAttribute("data-sort");
      const arrow = th.querySelector(".sort-arrow");
      if (!arrow) continue;
      if (key === state.sortKey) {
        arrow.textContent = state.sortDir === "asc" ? "▲" : "▼";
        th.setAttribute("aria-sort", state.sortDir === "asc" ? "ascending" : "descending");
      } else {
        arrow.textContent = "";
        th.removeAttribute("aria-sort");
      }
    }
  }

  function compareTasks(a, b) {
    const dir = state.sortDir === "asc" ? 1 : -1;
    let cmp = 0;

    switch (state.sortKey) {
      case "user":
        cmp = safeStr(a.user, "").localeCompare(safeStr(b.user, ""));
        break;
      case "node_id": {
        const aId = `${safeStr(a.node, "")}-${safeStr(a.job_id ?? a.pid, "")}`;
        const bId = `${safeStr(b.node, "")}-${safeStr(b.job_id ?? b.pid, "")}`;
        cmp = aId.localeCompare(bId, undefined, { numeric: true });
        break;
      }
      case "state": {
        const rank = (t) => {
          if (t.source === "login") return 2;
          const s = String(t.state || "").toUpperCase();
          if (s === "RUNNING") return 1;
          if (s === "PENDING") return 3;
          return 4;
        };
        cmp = rank(a) - rank(b);
        if (cmp === 0) cmp = safeStr(a.state, "").localeCompare(safeStr(b.state, ""));
        break;
      }
      case "tool_category":
        cmp = safeStr(a.tool_category, "").localeCompare(safeStr(b.tool_category, ""));
        break;
      case "name":
        cmp = safeStr(a.name, "").localeCompare(safeStr(b.name, ""));
        break;
      case "mem_mb": {
        const aMem = a.mem_is_default_min ? safeNum(a.mem_rss_mb, -1) : safeNum(a.mem_mb ?? a.mem_rss_mb, -1);
        const bMem = b.mem_is_default_min ? safeNum(b.mem_rss_mb, -1) : safeNum(b.mem_mb ?? b.mem_rss_mb, -1);
        cmp = aMem - bMem;
        break;
      }
      case "elapsed_sec":
        cmp = safeNum(a.elapsed_sec, -1) - safeNum(b.elapsed_sec, -1);
        break;
      case "cores":
      default:
        cmp = safeNum(a.cores, -1) - safeNum(b.cores, -1);
        break;
    }

    if (cmp !== 0) return cmp * dir;
    // Secondary tie-breakers
    const memTie = safeNum(b.mem_mb, 0) - safeNum(a.mem_mb, 0);
    if (memTie !== 0) return memTie;
    return safeStr(a.user, "").localeCompare(safeStr(b.user, ""));
  }

  function renderTasksPanel() {
    const snap = state.lastValidSnapshot;
    const rawTasks = snap && Array.isArray(snap.tasks) ? snap.tasks : [];

    // Rebuild task lookup map
    state.taskMap.clear();
    const indexedTasks = rawTasks.map((t, i) => {
      const key = getTaskUniqueKey(t, i);
      const item = { ...(t || {}), _key: key };
      state.taskMap.set(key, item);
      return item;
    });

    // Update tab counts (global snapshot counts)
    let countRunning = 0;
    let countPending = 0;
    let countLogin = 0;
    for (const t of indexedTasks) {
      if (t.source === "login") {
        countLogin += 1;
      } else if (t.source === "slurm") {
        const st = String(t.state || "").toUpperCase();
        if (st === "RUNNING") countRunning += 1;
        else if (st === "PENDING") countPending += 1;
      }
    }
    dom["tab-count-all"].textContent = String(indexedTasks.length);
    dom["tab-count-running"].textContent = String(countRunning);
    dom["tab-count-pending"].textContent = String(countPending);
    dom["tab-count-login"].textContent = String(countLogin);

    // Sync tab active classes
    const tabBtns = dom["status-tabs"].querySelectorAll(".tab-btn");
    for (const btn of tabBtns) {
      const isAct = btn.getAttribute("data-tab") === state.activeTab;
      btn.classList.toggle("active", isAct);
      btn.setAttribute("aria-selected", isAct ? "true" : "false");
    }

    renderToolFilterPills(indexedTasks);
    renderActiveFilterChips();
    updateSortHeadersUI();

    // Filter tasks
    const q = state.searchQuery.trim().toLowerCase();
    const filtered = indexedTasks.filter((t) => {
      if (state.selectedUser && safeStr(t.user, "") !== state.selectedUser) {
        return false;
      }
      if (state.activeTab === "slurm_running") {
        if (t.source !== "slurm" || String(t.state || "").toUpperCase() !== "RUNNING") return false;
      } else if (state.activeTab === "slurm_pending") {
        if (t.source !== "slurm" || String(t.state || "").toUpperCase() !== "PENDING") return false;
      } else if (state.activeTab === "login") {
        if (t.source !== "login") return false;
      }

      if (state.selectedTool !== "all") {
        if (safeStr(t.tool_category, "其他") !== state.selectedTool) return false;
      }

      if (q) {
        const haystack = [
          t.user,
          t.job_id,
          t.pid,
          t.node,
          t.name,
          t.summary,
          t.tool_category,
          t.work_dir,
          t.command,
          t.reason,
        ]
          .filter((v) => v !== null && v !== undefined)
          .join(" ")
          .toLowerCase();
        if (!haystack.includes(q)) return false;
      }

      return true;
    });

    filtered.sort(compareTasks);
    dom["tasks-filtered-summary"].textContent = `${filtered.length} / ${indexedTasks.length}`;

    if (filtered.length === 0) {
      dom["tasks-tbody"].innerHTML = `
        <tr>
          <td colspan="8" class="table-empty-cell">
            ${indexedTasks.length === 0 ? "当前服务器无正在运行或排队的任务" : "没有匹配当前筛选条件的任务"}
          </td>
        </tr>
      `;
      return;
    }

    const rowsHtml = [];
    for (const t of filtered) {
      const key = t._key;
      const expanded = state.expandedTaskIds.has(key);
      const user = safeStr(t.user, "--");
      const node = safeStr(t.node, t.source === "login" ? "login-1" : "compute-1");
      const idStr =
        t.source === "login"
          ? (t.pid !== null && t.pid !== undefined ? `PID ${t.pid}` : "--")
          : (t.job_id !== null && t.job_id !== undefined ? `#${t.job_id}` : "--");

      // State badge
      let stateHtml = "";
      const stUpper = String(t.state || "").toUpperCase();
      if (t.source === "login") {
        stateHtml = `<span class="state-badge state-login">直跑</span>`;
      } else if (stUpper === "RUNNING") {
        stateHtml = `<span class="state-badge state-running">RUNNING</span>`;
      } else if (stUpper === "PENDING") {
        const reasonPart = t.reason
          ? `<span class="pending-reason" title="排队原因: ${escapeHtml(t.reason)}">${escapeHtml(t.reason)}</span>`
          : "";
        stateHtml = `<span class="state-badge state-pending">PENDING</span>${reasonPart}`;
      } else {
        stateHtml = `<span class="state-badge state-other">${escapeHtml(safeStr(t.state, "UNKNOWN"))}</span>`;
      }

      const toolCat = safeStr(t.tool_category, "其他");
      const toolHtml = `<span class="tool-badge ${getToolBadgeClass(toolCat)}">${escapeHtml(toolCat)}</span>`;

      const nameStr = safeStr(t.name, "(未命名任务)");
      const summaryStr = safeStr(t.summary, "");

      const coresStr = hasNum(t.cores) ? `${fmtCores(t.cores)} 核` : "--";
      const cpuPctSub =
        t.source === "login" && hasNum(t.cpu_percent)
          ? `<span class="cores-sub num">${fmtNum(t.cpu_percent, 0)}% CPU</span>`
          : "";

      // Memory cell
      let memHtml = "";
      if (t.mem_is_default_min === true) {
        const rssSuffix = hasNum(t.mem_rss_mb)
          ? ` <span class="mem-normal num">· ${fmtGB(t.mem_rss_mb, 2)} GB (RSS)</span>`
          : "";
        memHtml = `<span class="mem-default-badge" title="该 Slurm 作业未指定 --mem，显示为默认最小配额">未限额 (默认1M)</span>${rssSuffix}`;
      } else {
        const fallbackMem = hasNum(t.mem_mb)
          ? `${fmtGB(t.mem_mb)} GB`
          : (hasNum(t.mem_rss_mb) ? `${fmtGB(t.mem_rss_mb)} GB (RSS)` : "--");
        const memDisplay = safeStr(t.mem_label, fallbackMem);
        memHtml = `<span class="mem-normal num">${escapeHtml(memDisplay)}</span>`;
      }

      const elapsedStr = safeStr(t.elapsed_str, "--");
      const limitHtml = t.time_limit_str
        ? `<span class="time-limit num">/ ${escapeHtml(t.time_limit_str)}</span>`
        : "";

      rowsHtml.push(`
        <tr class="task-row${expanded ? " expanded" : ""}" data-task-id="${escapeHtml(key)}">
          <td>
            <button type="button" class="user-filter-link" data-filter-user="${escapeHtml(user)}" title="点击筛选 ${escapeHtml(user)} 的任务">
              ${escapeHtml(user)}
            </button>
          </td>
          <td>
            <div class="node-id-cell">
              <span class="node-label">${escapeHtml(node)}</span>
              <span class="id-label num">${escapeHtml(idStr)}</span>
            </div>
          </td>
          <td>
            <div class="state-cell">${stateHtml}</div>
          </td>
          <td>${toolHtml}</td>
          <td>
            <div class="task-name-cell">
              <svg class="expand-chevron" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <polyline points="9 18 15 12 9 6"></polyline>
              </svg>
              <div class="task-title-wrap">
                <div class="task-name-main">${escapeHtml(nameStr)}</div>
                ${summaryStr ? `<div class="task-summary-sub" title="${escapeHtml(summaryStr)}">${escapeHtml(summaryStr)}</div>` : ""}
              </div>
            </div>
          </td>
          <td class="td-right">
            <div class="cores-cell">
              <span class="cores-main num">${escapeHtml(coresStr)}</span>
              ${cpuPctSub}
            </div>
          </td>
          <td class="td-right">${memHtml}</td>
          <td class="td-right">
            <div class="time-cell">
              <span class="num">${escapeHtml(elapsedStr)}</span>
              ${limitHtml}
            </div>
          </td>
        </tr>
      `);

      if (expanded) {
        const workDir = safeStr(t.work_dir, "(未上报工作目录)");
        const command = safeStr(t.command, "(未上报完整命令)");
        const hasRealWorkDir = Boolean(t.work_dir && String(t.work_dir).trim());
        const hasRealCmd = Boolean(t.command && String(t.command).trim());

        const metaItems = [
          `<span>来源: <strong>${escapeHtml(t.source === "login" ? "登录节点直跑" : "Slurm 作业")}</strong></span>`,
          `<span>分区: <strong>${escapeHtml(safeStr(t.partition, "--"))}</strong></span>`,
          `<span>开始时间: <strong>${escapeHtml(t.start_time ? fmtDateTime(t.start_time) : "--")}</strong></span>`,
        ];
        if (t.reason) {
          metaItems.push(`<span>排队原因: <strong>${escapeHtml(t.reason)}</strong></span>`);
        }
        if (hasNum(t.mem_rss_mb)) {
          metaItems.push(`<span>实时 RSS: <strong>${escapeHtml(fmtGB(t.mem_rss_mb))} GB</strong></span>`);
        }

        rowsHtml.push(`
          <tr class="drawer-row" data-drawer-for="${escapeHtml(key)}">
            <td colspan="8">
              <div class="drawer-content">
                <div class="drawer-meta-bar">${metaItems.join("")}</div>
                <div class="drawer-field">
                  <div class="drawer-field-head">
                    <span class="drawer-field-label">工作目录 (work_dir)</span>
                    ${
                      hasRealWorkDir
                        ? `<button type="button" class="copy-btn" data-copy-field="work_dir" data-task-id="${escapeHtml(key)}">复制路径</button>`
                        : ""
                    }
                  </div>
                  <pre class="drawer-code">${escapeHtml(workDir)}</pre>
                </div>
                <div class="drawer-field">
                  <div class="drawer-field-head">
                    <span class="drawer-field-label">完整命令 (command)</span>
                    ${
                      hasRealCmd
                        ? `<button type="button" class="copy-btn" data-copy-field="command" data-task-id="${escapeHtml(key)}">复制命令</button>`
                        : ""
                    }
                  </div>
                  <pre class="drawer-code">${escapeHtml(command)}</pre>
                </div>
              </div>
            </td>
          </tr>
        `);
      }
    }

    dom["tasks-tbody"].innerHTML = rowsHtml.join("");
  }

  function renderAll() {
    renderTopbarAndAlert();
    renderNodeCards();
    renderTrendChart();
    renderUsersPanel();
    renderTasksPanel();
    updateCountdownUI();
  }

  // =========================================================================
  // Event Listeners
  // =========================================================================
  function bindEvents() {
    // Theme toggle
    dom["btn-theme"].addEventListener("click", () => {
      const cur = document.documentElement.getAttribute("data-theme");
      applyTheme(cur === "light" ? "dark" : "light", true);
    });

    // Pause / Resume auto-refresh
    dom["btn-toggle-pause"].addEventListener("click", () => {
      state.paused = !state.paused;
      dom["icon-pause"].classList.toggle("hidden", state.paused);
      dom["icon-play"].classList.toggle("hidden", !state.paused);
      dom["btn-pause-label"].textContent = state.paused ? "恢复刷新" : "暂停刷新";
      if (!state.paused) {
        resetCountdown();
      }
      renderTopbarAndAlert();
      updateCountdownUI();
    });

    // Manual Refresh & Alert Retry
    dom["btn-refresh"].addEventListener("click", () => {
      loadData({ manual: true });
    });
    dom["btn-alert-retry"].addEventListener("click", () => {
      loadData({ manual: true });
    });

    // Quick filters from Node Cards
    dom["quick-filter-running"].addEventListener("click", () => {
      state.activeTab = state.activeTab === "slurm_running" ? "all" : "slurm_running";
      renderTasksPanel();
    });
    dom["quick-filter-pending"].addEventListener("click", () => {
      state.activeTab = state.activeTab === "slurm_pending" ? "all" : "slurm_pending";
      renderTasksPanel();
    });
    dom["quick-filter-login"].addEventListener("click", () => {
      state.activeTab = state.activeTab === "login" ? "all" : "login";
      renderTasksPanel();
    });

    // Chart legend toggles
    dom["chart-legend"].addEventListener("click", (ev) => {
      const btn = ev.target.closest("button[data-series]");
      if (!btn) return;
      const key = btn.getAttribute("data-series");
      if (!(key in state.visibleSeries)) return;
      state.visibleSeries[key] = !state.visibleSeries[key];
      btn.classList.toggle("active", state.visibleSeries[key]);
      renderTrendChart();
    });

    // Chart hover tooltip & resize sync
    dom["chart-stage"].addEventListener("mousemove", handleChartMouseMove);
    dom["chart-stage"].addEventListener("mouseleave", handleChartMouseLeave);
    if (typeof ResizeObserver === "function") {
      const chartResizeObserver = new ResizeObserver(() => {
        if (state.historyPoints.length > 0) {
          renderTrendChart();
        }
      });
      chartResizeObserver.observe(dom["chart-stage"]);
    } else {
      window.addEventListener("resize", () => {
        if (state.historyPoints.length > 0) {
          renderTrendChart();
        }
      });
    }

    // User sort switch
    document.querySelector(".user-sort-switch").addEventListener("click", (ev) => {
      const btn = ev.target.closest("button[data-user-sort]");
      if (!btn) return;
      const mode = btn.getAttribute("data-user-sort");
      if (mode !== "cores" && mode !== "mem") return;
      state.userSortBy = mode;
      document.querySelectorAll(".user-sort-switch .seg-btn").forEach((b) => {
        b.classList.toggle("active", b.getAttribute("data-user-sort") === mode);
      });
      renderUsersPanel();
    });

    // Click user card to toggle filter
    dom["users-list"].addEventListener("click", (ev) => {
      const card = ev.target.closest(".user-card[data-user]");
      if (!card) return;
      const user = card.getAttribute("data-user");
      state.selectedUser = state.selectedUser === user ? null : user;
      renderUsersPanel();
      renderTasksPanel();
    });

    // Task status tabs
    dom["status-tabs"].addEventListener("click", (ev) => {
      const btn = ev.target.closest(".tab-btn[data-tab]");
      if (!btn) return;
      state.activeTab = btn.getAttribute("data-tab") || "all";
      renderTasksPanel();
    });

    // Tool category pills
    dom["tool-filter-bar"].addEventListener("click", (ev) => {
      const btn = ev.target.closest(".tool-pill[data-tool]");
      if (!btn) return;
      const tool = btn.getAttribute("data-tool") || "all";
      state.selectedTool = state.selectedTool === tool && tool !== "all" ? "all" : tool;
      renderTasksPanel();
    });

    // Search input
    dom["task-search-input"].addEventListener("input", (ev) => {
      state.searchQuery = ev.target.value || "";
      dom["btn-clear-search"].classList.toggle("hidden", state.searchQuery.length === 0);
      renderTasksPanel();
    });

    dom["btn-clear-search"].addEventListener("click", () => {
      state.searchQuery = "";
      dom["task-search-input"].value = "";
      dom["btn-clear-search"].classList.add("hidden");
      renderTasksPanel();
      dom["task-search-input"].focus();
    });

    // Active filter chips clear
    dom["active-filters-chips"].addEventListener("click", (ev) => {
      const btn = ev.target.closest("button[data-clear-filter]");
      if (!btn) return;
      const kind = btn.getAttribute("data-clear-filter");
      if (kind === "user") {
        state.selectedUser = null;
        renderUsersPanel();
      } else if (kind === "tab") {
        state.activeTab = "all";
      } else if (kind === "tool") {
        state.selectedTool = "all";
      } else if (kind === "search") {
        state.searchQuery = "";
        dom["task-search-input"].value = "";
        dom["btn-clear-search"].classList.add("hidden");
      }
      renderTasksPanel();
    });

    dom["btn-reset-filters"].addEventListener("click", () => {
      state.selectedUser = null;
      state.activeTab = "all";
      state.selectedTool = "all";
      state.searchQuery = "";
      dom["task-search-input"].value = "";
      dom["btn-clear-search"].classList.add("hidden");
      renderUsersPanel();
      renderTasksPanel();
    });

    // Table header sort
    dom["tasks-table"].querySelector("thead").addEventListener("click", (ev) => {
      const th = ev.target.closest("th.sortable[data-sort]");
      if (!th) return;
      const key = th.getAttribute("data-sort");
      if (state.sortKey === key) {
        state.sortDir = state.sortDir === "desc" ? "asc" : "desc";
      } else {
        state.sortKey = key;
        state.sortDir =
          key === "cores" || key === "mem_mb" || key === "elapsed_sec" ? "desc" : "asc";
      }
      renderTasksPanel();
    });

    // Table body interactions: user filter click, copy button click, row expand toggle
    dom["tasks-tbody"].addEventListener("click", async (ev) => {
      // 1. Copy button inside drawer
      const copyBtn = ev.target.closest("button.copy-btn[data-copy-field]");
      if (copyBtn) {
        ev.stopPropagation();
        const taskId = copyBtn.getAttribute("data-task-id");
        const field = copyBtn.getAttribute("data-copy-field");
        const task = state.taskMap.get(taskId);
        const text = task && field ? task[field] : "";
        const ok = await copyToClipboard(text);
        if (ok) {
          const origLabel = field === "work_dir" ? "复制路径" : "复制命令";
          copyBtn.textContent = "已复制 ✓";
          copyBtn.classList.add("copied");
          showToast(field === "work_dir" ? "已复制工作目录路径" : "已复制完整命令");
          setTimeout(() => {
            copyBtn.textContent = origLabel;
            copyBtn.classList.remove("copied");
          }, 1600);
        } else {
          showToast("复制失败，请手动选中文本复制");
        }
        return;
      }

      // 2. Click username cell to filter by user
      const userBtn = ev.target.closest("button.user-filter-link[data-filter-user]");
      if (userBtn) {
        ev.stopPropagation();
        const user = userBtn.getAttribute("data-filter-user");
        if (!user || user === "--") return;
        state.selectedUser = state.selectedUser === user ? null : user;
        renderUsersPanel();
        renderTasksPanel();
        return;
      }

      // 3. Click task row to expand / collapse drawer
      const row = ev.target.closest("tr.task-row[data-task-id]");
      if (row) {
        const taskId = row.getAttribute("data-task-id");
        if (state.expandedTaskIds.has(taskId)) {
          state.expandedTaskIds.delete(taskId);
        } else {
          state.expandedTaskIds.add(taskId);
        }
        renderTasksPanel();
      }
    });
  }

  // =========================================================================
  // Bootstrap
  // =========================================================================
  function init() {
    cacheDom();
    initCustomTitle();
    initTheme();
    bindEvents();
    startClientSession();
    startScheduler();
    loadData({ manual: false });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
