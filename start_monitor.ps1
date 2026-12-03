[CmdletBinding()]
param(
    [Alias('Host')][string]$ListenAddress,
    [ValidateRange(0, 65535)][int]$Port,
    [ValidateRange(1, 2147483647)][int]$Interval,
    [string]$SshTarget,
    [ValidateRange(0, 1)][double]$RecommendRatio,
    [switch]$Mock,
    [switch]$Once,
    [switch]$OpenBrowser,
    [switch]$Background,
    [switch]$NoAutoShutdown,
    [switch]$Stop
)

$ErrorActionPreference = 'Stop'
$configPath = Join-Path $PSScriptRoot 'config.local.json'
$localCfg = $null
if (Test-Path -LiteralPath $configPath) {
    try {
        $localCfg = Get-Content -LiteralPath $configPath -Raw -Encoding UTF8 | ConvertFrom-Json
    } catch {
        $localCfg = $null
    }
}
$effHost = if ($PSBoundParameters.ContainsKey('ListenAddress')) { $ListenAddress } elseif ($localCfg -and $localCfg.host) { [string]$localCfg.host } else { '127.0.0.1' }
$effPort = if ($PSBoundParameters.ContainsKey('Port')) { $Port } elseif ($localCfg -and $localCfg.port) { [int]$localCfg.port } else { 8765 }
$browserHost = if ($effHost -eq '0.0.0.0') { '127.0.0.1' } else { $effHost }
$baseUrl = "http://${browserHost}:${effPort}"

if ($Stop) {
    try {
        $null = Invoke-RestMethod -Uri "$baseUrl/api/shutdown" -Method Post -TimeoutSec 2 -ErrorAction Stop
        Write-Host "已停止后台监控服务 ($baseUrl)" -ForegroundColor Green
    } catch {
        Write-Host "当前没有正在运行的监控服务 ($baseUrl)" -ForegroundColor Yellow
    }
    exit 0
}
$serverScript = Join-Path $PSScriptRoot 'backend\server.py'
$python = Get-Command python -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
$pythonArgs = @()
if (-not $python) {
    $python = Get-Command py -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    $pythonArgs += '-3'
}
if (-not $python) {
    throw '找不到 Python 3，请确认 python 或 py 命令在 PATH 中。'
}

$pythonArgs += @('-B', $serverScript, '--launcher')
if ($PSBoundParameters.ContainsKey('ListenAddress')) { $pythonArgs += @('--host', $ListenAddress) }
if ($PSBoundParameters.ContainsKey('Port')) { $pythonArgs += @('--port', "$Port") }
if ($PSBoundParameters.ContainsKey('Interval')) { $pythonArgs += @('--interval', "$Interval") }
if ($PSBoundParameters.ContainsKey('SshTarget')) { $pythonArgs += "--ssh-target=$SshTarget" }
if ($PSBoundParameters.ContainsKey('RecommendRatio')) {
    $pythonArgs += @('--recommend-ratio', $RecommendRatio.ToString([cultureinfo]::InvariantCulture))
}
if ($Mock) { $pythonArgs += '--mock' }
if ($Once) { $pythonArgs += '--once' }
if ($NoAutoShutdown) { $pythonArgs += '--no-auto-shutdown' }

$hasSavedTarget = $Mock -or $PSBoundParameters.ContainsKey('SshTarget') -or (
    $localCfg -and $localCfg.ssh_target -and $localCfg.ssh_target -ne 'your-ssh-alias-or-user@host'
)

if ($Background -and -not $Once -and $hasSavedTarget) {
    try {
        $health = Invoke-RestMethod -Uri "$baseUrl/api/health" -Method Get -TimeoutSec 1 -ErrorAction Stop
        if ($health -and $health.ok) {
            Write-Host "监控服务已在后台运行: $baseUrl/" -ForegroundColor Green
            if ($OpenBrowser) { Start-Process "$baseUrl/" }
            exit 0
        }
    } catch {}

    $pythonw = Get-Command pythonw -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    $bgExe = if ($pythonw) { $pythonw.Source } else { $python.Source }
    Start-Process -FilePath $bgExe -ArgumentList $pythonArgs -WindowStyle Hidden | Out-Null
    for ($i = 0; $i -lt 25; $i++) {
        Start-Sleep -Milliseconds 150
        try {
            $health = Invoke-RestMethod -Uri "$baseUrl/api/health" -Method Get -TimeoutSec 1 -ErrorAction Stop
            if ($health -and $health.ok) { break }
        } catch {}
    }
    if ($OpenBrowser) { Start-Process "$baseUrl/" }
    Write-Host "监控服务已在后台静默启动: $baseUrl/" -ForegroundColor Green
    exit 0
}

if ($OpenBrowser) { $pythonArgs += '--open-browser' }
& $python.Source @pythonArgs
exit $LASTEXITCODE
