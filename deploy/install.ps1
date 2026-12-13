# Usage: install.ps1 [-Hub https://example.com/llm-monitor] [-Machine NAME]
# The ingest token is always read from a hidden prompt so it never lands in shell history.
param([string]$Hub = '', [string]$Machine = '')
$ErrorActionPreference = "Stop"
$Root = Split-Path $PSScriptRoot
Set-Location $Root
if (!$Hub) { $Hub = Read-Host 'Hub URL (e.g. https://example.com/llm-monitor or http://100.64.0.10:18765)' }
$Hub = $Hub.Trim().TrimEnd('/')
if ($Hub -notmatch '^https?://[^/\s]+(/[^\s?#]*)?$') { throw 'Invalid Hub URL' }
$Key = Read-Host 'Ingest token (kd_...) or legacy API_KEY' -AsSecureString
if (!$Machine) { $Machine = Read-Host "Machine ID (default $env:COMPUTERNAME)" }
if (!$Machine) { $Machine = $env:COMPUTERNAME }
if (!(Test-Path .venv\Scripts\pythonw.exe)) {
  if (Get-Command py -ErrorAction SilentlyContinue) { py -3 -m venv .venv }
  else { python -m venv .venv }
  if ($LASTEXITCODE) { throw 'Python 3.11+ required' }
}
& .\.venv\Scripts\python.exe -m pip install 'zstandard>=0.23'
if ($LASTEXITCODE) { throw 'Install failed' }
New-Item -ItemType Directory -Force runtime | Out-Null
$Account = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
& icacls.exe runtime /inheritance:r /grant:r "${Account}:(OI)(CI)F" | Out-Null
if ($LASTEXITCODE) { throw 'Cannot protect settings' }
$Config = @{HUB_URL=$Hub; MACHINE_ID=$Machine; INGEST_TOKEN=[System.Net.NetworkCredential]::new('', $Key).Password}
$Config | ConvertTo-Json | Set-Content runtime\windows.json -Encoding UTF8
$Action = New-ScheduledTaskAction -Execute "$Root\.venv\Scripts\pythonw.exe" -Argument 'collector.py' -WorkingDirectory $Root
$Trigger = New-ScheduledTaskTrigger -AtLogOn -User $Account
$Options = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew
$Principal = New-ScheduledTaskPrincipal -UserId $Account -LogonType Interactive -RunLevel Limited
$Name = "LLM-Monitor-$env:USERNAME"
Register-ScheduledTask -TaskName $Name -Action $Action -Trigger $Trigger -Settings $Options -Principal $Principal -Force | Out-Null
Stop-ScheduledTask -TaskName $Name -ErrorAction SilentlyContinue
Start-ScheduledTask -TaskName $Name
Write-Host "Started $Name. See runtime\collector.log"
