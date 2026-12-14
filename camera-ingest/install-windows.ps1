# Orange Hub Windows Camera Ingest One-Click Installer
# Run in PowerShell on your home Windows PC:
#   powershell -ExecutionPolicy Bypass -File .\install-windows.ps1

$ErrorActionPreference = "Stop"

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$LegacyAppDir = Join-Path $env:LOCALAPPDATA "FamilyHubCameraIngest"
$AppDir = Join-Path $env:LOCALAPPDATA "OrangeHubCameraIngest"
if ((Test-Path (Join-Path $LegacyAppDir "config.env")) -and -not (Test-Path (Join-Path $AppDir "config.env"))) {
    $AppDir = $LegacyAppDir
}
$EnvFile = Join-Path $AppDir "config.env"
$InboxDir = "C:\CameraIngest\Inbox"

Write-Host "==> 1/4 Checking Python 3..."
$pythonExe = (Get-Command pythonw.exe -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty Source)
$pythonCli = (Get-Command python.exe -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty Source)
if (-not $pythonCli) {
    throw "Python 3 not found! Install Python 3 from https://www.python.org/downloads/ (check 'Add python.exe to PATH') and re-run."
}
if (-not $pythonExe) { $pythonExe = $pythonCli }

Write-Host "==> 2/4 Copying scripts to $AppDir..."
New-Item -ItemType Directory -Force -Path $AppDir | Out-Null
New-Item -ItemType Directory -Force -Path $InboxDir | Out-Null
Copy-Item -Force (Join-Path $ScriptDir "immich_ingest.py") (Join-Path $AppDir "immich_ingest.py")
Copy-Item -Force (Join-Path $ScriptDir "windows_ingest.py") (Join-Path $AppDir "windows_ingest.py")

if (-not (Test-Path $EnvFile)) {
@"
# Orange Hub Windows Camera Ingest Configuration
IMMICH_URL=https://photos.example.com
IMMICH_API_KEY=REPLACE_WITH_YOUR_IMMICH_API_KEY
DEFAULT_ALBUM_NAME=

# Point your camera utility auto-download destination folder here:
INBOX_DIR=$InboxDir

# Automatically remove files from Inbox AFTER confirmed upload to Immich (keeps disk clean!)
DELETE_INBOX_AFTER_UPLOAD=true

# Automatically ingest any plugged-in SD card containing DCIM\ (read-only, never deletes from SD card)
WATCH_REMOVABLE_SD=true
INGEST_DEVICE_ID=camera-ingest-windows
"@ | Set-Content -Encoding UTF8 $EnvFile
    Write-Host "Created $EnvFile -- please fill in IMMICH_URL and IMMICH_API_KEY!"
} else {
    Write-Host "Keeping existing $EnvFile"
}

Write-Host "==> 3/4 Registering background Windows Scheduled Task (auto-starts at logon, hidden window)..."
$TaskName = "OrangeHubCameraIngest"
$Action = New-ScheduledTaskAction -Execute $pythonExe -Argument "`"$AppDir\windows_ingest.py`" --env `"$EnvFile`"" -WorkingDirectory $AppDir
$Trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$Settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Days 3650) -RestartCount 5 -RestartInterval (New-TimeSpan -Minutes 1)

Register-ScheduledTask -TaskName $TaskName -Action $Action -Trigger $Trigger -Settings $Settings -Description "Auto-uploads camera inbox and SD card photos to Orange Hub Immich" -Force | Out-Null

Write-Host "==> 4/4 Testing Immich connection..."
$envText = Get-Content -Raw $EnvFile
if (($envText -match "REPLACE_WITH_YOUR_IMMICH_API_KEY") -or ($envText -match "https://photos\.example\.com")) {
    Write-Host ""
    Write-Host "NEXT STEP: Edit $EnvFile to set your real IMMICH_URL and IMMICH_API_KEY, then run:" -ForegroundColor Yellow
    Write-Host "  python `"$AppDir\windows_ingest.py`" --env `"$EnvFile`" --self-test"
    Write-Host "  Start-ScheduledTask -TaskName $TaskName"
} else {
    & $pythonCli "$AppDir\windows_ingest.py" --env "$EnvFile" --self-test
    Start-ScheduledTask -TaskName $TaskName
    Write-Host "Background watcher is now RUNNING! Log file: $AppDir\camera-ingest.log" -ForegroundColor Green
}
