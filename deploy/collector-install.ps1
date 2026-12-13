# 刻度 · 采集端一键安装 / 升级（Windows PowerShell 5.1+，无需管理员）
#
#   全新安装：& ([scriptblock]::Create((irm '__HUB_URL__/api/collector/install.ps1')))
#   一键升级：& ([scriptblock]::Create((irm '__HUB_URL__/api/collector/install.ps1'))) -Upgrade
#
# 同一条命令幂等：检测到已有安装（.env 或旧版 runtime\windows.json）就升级——停计划任务并结束本目录的采集进程
# → 下载并校验代码包 → 只覆盖代码 → 依赖有变化才更新 → 增量回填 → 重新拉起计划任务；否则全新安装。
# .env、runtime\windows.json、.venv 与 runtime\ 里的状态文件永远不会被覆盖。
# 旧版 deploy\install.ps1 装的节点：自动从计划任务「LLM-Monitor-<用户名>」找到原目录并原地升级。
[CmdletBinding()]
param(
  [string]$HubUrl = '__HUB_URL__',
  [string]$Token = '',
  [string]$NodeName = '',
  [string]$InstallDir = '',
  [switch]$Upgrade,
  [switch]$SkipBackfill
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'  # 5.1 的下载进度条会让下载慢几十倍
try {
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
} catch { }

$TaskName = "LLM-Monitor-$env:USERNAME"
$CodeFiles = @('collector.py', 'adapters.py', 'requirements-collector.txt', 'version.json')

function Say([string]$m) { Write-Host "==> $m" -ForegroundColor Cyan }
function Ok([string]$m) { Write-Host "  [OK] $m" -ForegroundColor Green }
function Warn([string]$m) { Write-Host "  [!] $m" -ForegroundColor Yellow }

function Get-TaskDir {
  $t = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  if ($t -and $t.Actions -and $t.Actions[0].WorkingDirectory) { return $t.Actions[0].WorkingDirectory.Trim('"') }
  return $null
}

function Read-Config([string]$Dir) {
  $c = @{}
  $envFile = Join-Path $Dir '.env'
  if (Test-Path -LiteralPath $envFile) {
    foreach ($line in Get-Content -LiteralPath $envFile -Encoding UTF8) {
      if ($line -match '^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$') { $c[$Matches[1]] = $Matches[2].Trim('"', "'") }
    }
  }
  $json = Join-Path $Dir 'runtime\windows.json'
  if (Test-Path -LiteralPath $json) {
    $j = Get-Content -LiteralPath $json -Raw -Encoding UTF8 | ConvertFrom-Json
    foreach ($p in $j.PSObject.Properties) { $c[$p.Name] = [string]$p.Value }
  }
  return $c
}

function Get-InstalledVersion([string]$Dir) {
  $vj = Join-Path $Dir 'version.json'
  if (Test-Path -LiteralPath $vj) {
    try { $v = (Get-Content -LiteralPath $vj -Raw -Encoding UTF8 | ConvertFrom-Json).version; if ($v) { return [string]$v } } catch { }
  }
  $py = Join-Path $Dir 'collector.py'
  if (Test-Path -LiteralPath $py) {
    $m = Select-String -LiteralPath $py -Pattern '^COLLECTOR_VERSION\s*=\s*"([^"]+)"' | Select-Object -First 1
    if ($m) { return $m.Matches[0].Groups[1].Value }
  }
  return '旧版（无版本号）'
}

# 只结束本安装目录 .venv 启动的 collector.py：venv 的 python(w).exe 是启动器，真正的解释器是它的子进程
function Stop-Collector([string]$Dir) {
  if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
    Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    Disable-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue | Out-Null
  }
  $venv = (Join-Path $Dir '.venv') + '\'
  $all = @(Get-CimInstance Win32_Process -Filter "Name='python.exe' OR Name='pythonw.exe'" -ErrorAction SilentlyContinue)
  $launchers = @($all | Where-Object {
      $_.ExecutablePath -and $_.ExecutablePath.StartsWith($venv, [StringComparison]::OrdinalIgnoreCase) -and $_.CommandLine -match 'collector\.py'
    })
  $ids = @($launchers | ForEach-Object { $_.ProcessId })
  $targets = @($all | Where-Object { ($ids -contains $_.ProcessId) -or (($ids -contains $_.ParentProcessId) -and $_.CommandLine -match 'collector\.py') })
  foreach ($p in $targets) { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue }
  if ($targets.Count) { Start-Sleep -Milliseconds 800 }
  Ok "已停止后台采集（结束 $($targets.Count) 个进程）"
}

function Test-Python($Cmd) {
  $exe = $Cmd[0]
  $pre = @($Cmd | Select-Object -Skip 1)
  try {
    $v = & $exe @pre -c "import sys, venv; print('%d.%d' % sys.version_info[:2])" 2>$null
  } catch { return $false }
  return ($LASTEXITCODE -eq 0 -and "$v" -match '^3\.(\d+)$' -and [int]$Matches[1] -ge 10)
}

function Find-Python {
  $cands = New-Object System.Collections.ArrayList
  if (Get-Command py -ErrorAction SilentlyContinue) { [void]$cands.Add(@('py', '-3')) }
  foreach ($n in 'python', 'python3') {
    $c = Get-Command $n -ErrorAction SilentlyContinue
    if ($c -and $c.Source -and $c.Source -notmatch '\\WindowsApps\\') { [void]$cands.Add(@($c.Source)) }
  }
  $globs = @("$env:LOCALAPPDATA\Programs\Python\Python3*\python.exe", "$env:ProgramFiles\Python3*\python.exe")
  foreach ($f in Get-ChildItem -Path $globs -ErrorAction SilentlyContinue | Sort-Object FullName -Descending) { [void]$cands.Add(@($f.FullName)) }
  foreach ($c in $cands) { if (Test-Python $c) { return , $c } }
  return $null
}

function Get-Python {
  $py = Find-Python
  if ($py) { return , $py }
  if (Get-Command winget -ErrorAction SilentlyContinue) {
    $ans = Read-Host '未检测到 Python 3.10+。是否用 winget 为当前用户安装 Python 3.12？[Y/n]'
    if ($ans -eq '' -or $ans -match '^[Yy]') {
      & winget install -e --id Python.Python.3.12 --scope user --accept-package-agreements --accept-source-agreements
      $py = Find-Python
      if ($py) { return , $py }
    }
  }
  throw '需要 Python 3.10 或更新版本：请从 https://www.python.org/downloads/ 安装（勾选 Add python.exe to PATH）后重新运行。'
}

function Get-Bundle([string]$Hub) {
  $meta = Invoke-RestMethod -Uri "$Hub/api/collector/version" -UseBasicParsing
  $tmp = Join-Path ([IO.Path]::GetTempPath()) ('aum-' + [guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Path $tmp | Out-Null
  $zip = Join-Path $tmp 'bundle.zip'
  Invoke-WebRequest -Uri "$Hub/api/collector/bundle.zip" -OutFile $zip -UseBasicParsing
  $sha = (Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($sha -ne [string]$meta.sha256) { throw '代码包校验失败（sha256 不一致），已中止，原有安装未改动。' }
  $out = Join-Path $tmp 'x'
  Expand-Archive -LiteralPath $zip -DestinationPath $out -Force
  foreach ($f in $CodeFiles) { if (-not (Test-Path -LiteralPath (Join-Path $out $f))) { throw "代码包缺少 $f" } }
  return @{ Dir = $out; Tmp = $tmp; Version = [string]$meta.version; Sha = $sha }
}

function Register-Collector([string]$Dir) {
  $account = [Security.Principal.WindowsIdentity]::GetCurrent().Name
  # pythonw.exe：后台静默运行，不弹黑框
  $action = New-ScheduledTaskAction -Execute (Join-Path $Dir '.venv\Scripts\pythonw.exe') -Argument 'collector.py' -WorkingDirectory $Dir
  $trigger = New-ScheduledTaskTrigger -AtLogOn -User $account
  $options = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew
  $principal = New-ScheduledTaskPrincipal -UserId $account -LogonType Interactive -RunLevel Limited
  Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $options -Principal $principal -Force | Out-Null
}

function Start-Collector([string]$Dir) {
  Enable-ScheduledTask -TaskName $TaskName | Out-Null
  Start-ScheduledTask -TaskName $TaskName
  Start-Sleep -Seconds 4
  $venv = (Join-Path $Dir '.venv') + '\'
  $running = @(Get-CimInstance Win32_Process -Filter "Name='pythonw.exe'" -ErrorAction SilentlyContinue | Where-Object {
      $_.ExecutablePath -and $_.ExecutablePath.StartsWith($venv, [StringComparison]::OrdinalIgnoreCase)
    })
  if ($running.Count) { Ok "后台采集已启动（计划任务 $TaskName，登录后自动运行）" }
  else { Warn "计划任务已启动，但暂未看到采集进程；请查看 $Dir\runtime\collector.log" }
}

function Invoke-Install {
  if (-not $InstallDir) {
    $InstallDir = Get-TaskDir
    if (-not $InstallDir) { $InstallDir = Join-Path $env:LOCALAPPDATA 'agentic-usage-monitor' }
  }
  $dir = [IO.Path]::GetFullPath($InstallDir)
  $envFile = Join-Path $dir '.env'
  $existing = (Test-Path -LiteralPath $envFile) -or (Test-Path -LiteralPath (Join-Path $dir 'runtime\windows.json'))
  if ($Upgrade -and -not $existing) { throw "未找到已有安装（$dir）。首次接入请去掉 -Upgrade 再运行。" }

  $config = @{}
  if ($existing) { $config = Read-Config $dir }
  $hub = $HubUrl.Trim().TrimEnd('/')
  if (-not $hub -and $config['HUB_URL']) { $hub = $config['HUB_URL'].Trim().TrimEnd('/') }
  if ($hub -notmatch '^https?://[^/\s]+(/[^\s?#]*)?$') { throw '缺少或无效的 Hub 地址：请加上 -HubUrl https://你的域名/llm-monitor' }

  $tok = ''
  $node = $NodeName
  if ($existing) {
    $old = Get-InstalledVersion $dir
    Say "检测到已有安装：$dir（当前版本 $old）"
  } else {
    Say "全新安装到 $dir"
    $tok = $Token
    if (-not $tok) {
      $secure = Read-Host '粘贴你的采集令牌（网页右上角「接入采集端」复制，输入时不显示）' -AsSecureString
      $tok = [Net.NetworkCredential]::new('', $secure).Password
    }
    $tok = ($tok -replace '\s', '')
    if (-not $tok) { throw '采集令牌不能为空' }
    if ($tok -notmatch '^[A-Za-z0-9._~+/=-]+$') { throw '采集令牌格式不对，请从网页重新复制' }
    if (-not $node) { $node = $env:COMPUTERNAME }
    if ($node -notmatch '^[A-Za-z0-9._-]{1,64}$') { throw "节点名称只能包含字母、数字、点、下划线和短横线：$node" }
  }

  $py = Get-Python
  Say "下载代码包：$hub/api/collector/bundle.zip"
  $bundle = Get-Bundle $hub
  Ok "代码包 $($bundle.Version) 校验通过（sha256 $($bundle.Sha.Substring(0, 12))…）"

  $taskExists = [bool](Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue)
  $done = $false
  try {
    if ($existing) { Stop-Collector $dir }
    New-Item -ItemType Directory -Force -Path (Join-Path $dir 'runtime') | Out-Null

    # 只覆盖代码文件；.env / windows.json / .venv / runtime\ 原样保留
    foreach ($f in $CodeFiles) { Copy-Item -LiteralPath (Join-Path $bundle.Dir $f) -Destination (Join-Path $dir $f) -Force }
    Ok "代码已更新（$($CodeFiles -join ', ')）"

    $venvPy = Join-Path $dir '.venv\Scripts\python.exe'
    if (-not (Test-Path -LiteralPath (Join-Path $dir '.venv\Scripts\pythonw.exe'))) {
      Say '创建虚拟环境'
      & $py[0] @($py | Select-Object -Skip 1) -m venv (Join-Path $dir '.venv')
      if ($LASTEXITCODE) { throw '创建虚拟环境失败' }
    }
    $req = Join-Path $dir 'requirements-collector.txt'
    $stamp = Join-Path $dir '.venv\.collector-requirements.sha256'
    $want = (Get-FileHash -LiteralPath $req -Algorithm SHA256).Hash
    $have = if (Test-Path -LiteralPath $stamp) { (Get-Content -LiteralPath $stamp -Raw).Trim() } else { '' }
    if ($want -ne $have) {
      Say '安装采集端依赖'
      & $venvPy -m pip install --disable-pip-version-check -q -r $req
      if ($LASTEXITCODE) { throw '依赖安装失败' }
      Set-Content -LiteralPath $stamp -Value $want -Encoding ASCII
      Ok '依赖已安装'
    } else { Ok '依赖无变化，跳过' }

    if (-not $existing) {
      $lines = @('# 刻度采集端配置（一键安装脚本生成；升级不会覆盖本文件）', "HUB_URL=$hub", "MACHINE_ID=$node", "INGEST_TOKEN=$tok", 'SYNC_SECONDS=60')
      [IO.File]::WriteAllLines($envFile, $lines, (New-Object Text.UTF8Encoding $false))
      $account = [Security.Principal.WindowsIdentity]::GetCurrent().Name
      & icacls.exe $envFile /inheritance:r /grant:r "${account}:F" | Out-Null
      Ok "已写入配置 $envFile（仅当前用户可读）"
    }

    Push-Location $dir
    try {
      Say '验证与 Hub 的连接'
      & $venvPy collector.py --ping
      if ($LASTEXITCODE) {
        if (-not $existing) {
          # 首次安装失败：删掉配置，重新运行时会再次询问令牌
          Remove-Item -LiteralPath $envFile -Force -ErrorAction SilentlyContinue
          throw '心跳上报失败：请确认 Hub 地址可以访问、令牌复制完整后重新运行'
        }
        throw "心跳上报失败：请检查 $dir 中 .env（或 runtime\windows.json）的 HUB_URL 与令牌"
      }
      if ($existing -and -not $SkipBackfill) {
        Say '增量回填历史耗时与额度快照（日志多时需要几分钟）'
        & $venvPy collector.py --backfill-quotas --backfill-durations
        if ($LASTEXITCODE) { Warn '回填未完成，可稍后重新运行升级命令补齐；不影响正常采集' } else { Ok '回填完成' }
      }
    } finally { Pop-Location }

    Register-Collector $dir
    Start-Collector $dir
    $done = $true
  } finally {
    Remove-Item -LiteralPath $bundle.Tmp -Recurse -Force -ErrorAction SilentlyContinue
    # 失败时也把原来的计划任务重新启用并拉起，不让采集停在半路
    if (-not $done -and $taskExists) {
      Enable-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue | Out-Null
      Start-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    }
  }

  if ($existing) { Ok "升级完成（$old → $($bundle.Version)）" }
  else { Ok "安装完成（版本 $($bundle.Version)）。约一分钟后网页顶栏会出现节点「$node」" }
  Write-Host "    安装目录：$dir    日志：$dir\runtime\collector.log"
  Write-Host "    以后升级：& ([scriptblock]::Create((irm '$hub/api/collector/install.ps1'))) -Upgrade"
}

Invoke-Install
