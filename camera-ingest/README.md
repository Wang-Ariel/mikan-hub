# Camera & SD Card Auto-Ingest Tool for Orange Hub (Windows / Linux)

Automatically import photos, RAW files, and videos from a camera Wi-Fi inbox (for example, Canon EOS Utility) or removable SD cards straight into your self-hosted Immich Cloud Photos (`https://photos.example.com`), with zero local disk accumulation:

1. **Wireless Inbox Mode (Camera Wi-Fi → Inbox → Immich)**:
   - Configure your camera's companion utility (e.g., Canon EOS Utility) to download incoming **JPG + RAW + MOV** files into `C:\CameraIngest\Inbox`.
   - The background watcher `windows_ingest.py` waits until each file stabilizes (3 seconds unchanged), deduplicates by SHA-1, streams the upload into Immich (optionally adding to `DEFAULT_ALBUM_NAME`), and **removes the temporary Inbox file after confirmed upload**.
2. **Removable SD Card Mode (Read-Only)**:
   - Plug any SD card containing a `DCIM\` directory into your card reader; the background watcher detects it within 5 seconds and streams all new media into Immich (**read-only — never modifies or deletes files on the SD card**).
   - Both modes share the same local SQLite dedup ledger and Immich SHA-1 check.

---

## Windows Setup

### Step 1: Configure Your Camera Utility (Optional Wireless Mode)
1. Point your camera utility's auto-download destination folder to `C:\CameraIngest\Inbox` and enable auto-start on login.

### Step 2: Install the Orange Hub Camera Ingest Watcher
Run in PowerShell (Python 3 stdlib only, zero third-party dependencies):

```powershell
git clone <your-orange-hub-repo-url>
cd orange-hub\camera-ingest
powershell -ExecutionPolicy Bypass -File .\install-windows.ps1
```

### Step 3: Configure `IMMICH_URL` & `IMMICH_API_KEY`
1. In your Immich Web UI, open **Account Settings → API Keys → New API Key** with minimal permissions:
   - `asset.upload`, `asset.read`, `album.read`, `album.create`, `albumAsset.create`, `user.read`
2. Edit `%LOCALAPPDATA%\OrangeHubCameraIngest\config.env`, set `IMMICH_URL` (e.g. `https://photos.example.com`) and `IMMICH_API_KEY`.
3. Run the self-test and start the scheduled task:

```powershell
python "$env:LOCALAPPDATA\OrangeHubCameraIngest\windows_ingest.py" --self-test
Start-ScheduledTask -TaskName OrangeHubCameraIngest
```

When you see `Immich auth OK! Connected as <Your Name> (<your-email>)`, setup is complete.

---

## Recursive Historical Folder Upload (`upload_folder.py`)

```powershell
# 1. Preview without uploading
python upload_folder.py "D:\Photos" --url "https://photos.example.com" --album-by-folder --dry-run

# 2. Upload recursively, auto-creating one album per top-level subfolder
python upload_folder.py "D:\Photos" --url "https://photos.example.com" --album-by-folder

# 3. Upload an entire folder into a single album
python upload_folder.py "D:\TripPhotos" --url "https://photos.example.com" --album "Summer Trip"
```

---

## Maintenance Commands

```powershell
Get-Content "$env:LOCALAPPDATA\OrangeHubCameraIngest\camera-ingest.log" -Wait -Tail 30
Get-ScheduledTask -TaskName OrangeHubCameraIngest
Stop-ScheduledTask -TaskName OrangeHubCameraIngest
Start-ScheduledTask -TaskName OrangeHubCameraIngest
```
