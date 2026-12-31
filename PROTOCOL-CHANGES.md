# localdrop Protocol Specification & Changes

This document defines the exact **localdrop v1** LAN protocol used by localdrop (PC) so PC and mobile apps discover and transfer files identically on the same Wi-Fi or hotspot with **no internet** and **no manual IP entry**.

All duplicate-handling, folder-merge, and `.part` resume extensions below are **backward compatible** with minimal localdrop v1 peers.

---

## 1. Discovery (UDP Port `45454`)

- **Multicast group:** `224.0.0.167`
- **Port:** `45454` (UDP, `reuseAddr: true`, multicast TTL `1`)
- **Interval:** Every `2000 ms`, broadcast JSON to:
  1. Multicast `224.0.0.167:45454` on every active IPv4 interface
  2. Each active interface's directed subnet broadcast address (e.g., `192.168.137.255` for Windows hotspot, `192.168.43.255` for Android hotspot)
  3. Limited broadcast `255.255.255.255:45454` fallback
- **Packet JSON:**
  ```json
  {
    "app": "droplink",
    "v": 1,
    "id": "<uuid>",
    "name": "<device name>",
    "type": "pc",
    "port": 45455
  }
  ```
  - `type`: `"pc"` or `"mobile"`
  - `port`: HTTP transfer server port (default `45455`)
- **Receive rules:**
  1. Ignore packets whose `id` equals our own device `id`.
  2. Read the sender's IP from the UDP packet source address (`rinfo.address`), never from the JSON body.
  3. Show discovered devices **immediately** in the Available devices list.
  4. If the packet does **not** have `"reply": true`, reply directly via unicast to `rinfo.address:rinfo.port` with the same JSON plus `"reply": true`.
  5. **Never answer a packet that has `"reply": true`** (prevents ping-pong loops).
  6. **Remove** any device after **6 seconds** (`6000 ms`) of silence.
  7. Show a clear error banner if binding UDP `45454` fails (e.g., `EADDRINUSE`, `EACCES`, or no active network interface).

---

## 2. Transfer Server (HTTP Port `45455`)

Every device runs an HTTP/1.1 server bound to `0.0.0.0:45455` (configurable in Settings).

### 2.1 Minimal Required Endpoints (Core localdrop v1)

#### `GET /info`
Returns the device's exact discovery JSON:
```json
{
  "app": "droplink",
  "v": 1,
  "id": "<uuid>",
  "name": "<device name>",
  "type": "pc",
  "port": 45455
}
```

#### `POST /hello`
Sent by a QR scanner immediately after `GET /info` succeeds so both devices list each other.
- **Request JSON:** Scanner's discovery JSON (`{ app, v, id, name, type, port }`).
- **Behavior:** Server derives scanner IP from the TCP socket (`req.socket.remoteAddress`), adds/refreshes the peer with `source: "qr"`, and returns `200 OK` with its own discovery JSON.

#### `POST /request`
Minimal request body:
```json
{
  "id": "<sender uuid>",
  "name": "<sender name>",
  "files": [
    {
      "fileId": "f-1",
      "name": "photo.jpg",
      "size": 1048576
    }
  ]
}
```
Optional backward-compatible fields:
- Top-level: `"type": "pc" | "mobile"`, `"folderName": "MyFolder"`
- Per file: `"mime"`, `"category"`, `"sha256"`, `"relativePath"`, `"mtimeMs"`

Responses:
- **Declined:** `403 Forbidden` with `{ "accepted": false, "reason": "Transfer declined by recipient." }`
- **Accepted:** `200 OK` with `{ "token": "<opaque-token>" }` plus optional duplicate/resume fields:
  ```json
  {
    "token": "<opaque-token>",
    "accepted": true,
    "acceptedFileIds": ["f-2"],
    "skippedFileIds": ["f-1"],
    "alreadyExistsFileIds": ["f-1"],
    "resumeOffsets": { "f-2": 4194304 }
  }
  ```
- **Minimal-client rule:** Senders treat omitted `acceptedFileIds` as "all requested files accepted".

#### `POST /upload?token=<token>&fileId=<fileId>`
- Streams the **raw file bytes** as the HTTP request body (never buffered whole in memory).
- Invalid/missing token returns `401 Unauthorized`.
- File names and relative paths are sanitized (strips `..`, drive letters, control characters, and Windows reserved names like `CON`/`NUL`).
- Never overwrites existing files by default (defaults to **Keep both**: `name (1).ext`).
- Stages every file into `<finalPath>.localdrop.part` and atomically renames only after size (and SHA-256 when provided) is verified.

---

## 3. QR Fallback Pairing

- **No manual IP entry** anywhere in the UI.
- **Show QR** encodes:
  ```json
  {
    "app": "droplink",
    "ips": ["192.168.1.25", "192.168.137.1"],
    "port": 45455,
    "id": "<uuid>",
    "name": "<device name>"
  }
  ```
- **Scan QR** parses the JSON, tries each IP via `GET /info`, and on first success sends `POST /hello` with its own discovery JSON so both sides list each other immediately.

---

## 4. Optional Backward-Compatible Extensions

### 4.1 Duplicate Pre-Check (`POST /preflight`)
- Request: `{ "folderName"?: string, "files": [{ "fileId", "name", "size", "relativePath"? }] }`
- Response: `{ "matchingFileIds": ["f-1"] }`
- Sender hashes **only** files whose target name/path and exact byte size already exist on the receiver.
- If a peer does not implement `/preflight`, the sender skips pre-hashing and goes straight to `POST /request`.

### 4.2 Duplicate Handling & Folder Merge
- Identical files (matching name, size, and SHA-256) are auto-skipped and shown as `"Already exists"`.
- Non-identical duplicates prompt the receiver with **Keep both** (default), **Skip**, or **Replace**, plus **Apply to all**.
- Folders merge into `<downloadDir>/<folderName>/`, applying duplicate choices per file and never deleting unrelated files.

### 4.3 Incomplete `.part` Files, Resume & Deferred Commit
- Receiver writes into `<finalPath>.localdrop.part` with sidecar metadata `<finalPath>.localdrop.part.json` (`sourceName`, `relativePath`, `size`, `mtimeMs`).
- On retry, resume from `Content-Range: bytes <offset>-<size-1>/<size>` **only** if `sourceName`, `size`, and `mtimeMs` all still match; otherwise restart from byte `0`.
- When sender passes `X-localdrop-Defer-Commit: 1` on `POST /upload`, receiver responds `{ "ok": true, "pendingCommit": true, "fileId", "bytesReceived", "sha256" }` without renaming yet.
- Sender then calls `POST /commit?token=<token>&fileId=<fileId>` with `{ "sha256": "<64-char hex>" }`. Receiver verifies disk size + SHA-256 before atomically replacing (keeping the old file untouched on failure).
- Cancel endpoint: `POST /cancel?token=<token>` cancels the session and deletes `.localdrop.part` and `.localdrop.part.json` files.
- **Remove** deletes **only** `.localdrop.part` and `.localdrop.part.json` after a checksum/commit failure.

---

## 5. Platform Requirements

### Windows (this PC app)
- Inbound firewall allow rules on **both Private and Public** network profiles:
  - **UDP `45454`** — LAN Discovery (`localdrop LAN Discovery (UDP 45454)`)
  - **TCP `45455`** (or custom port) — File Transfer (`localdrop File Transfer (TCP 45455)`)
- Implemented in `src/main/firewall.ts` with status check and one-click UAC elevation button in **Available devices** and **Settings**.

### Android (apply in the separate mobile repo — no Android project lives in this repo)
- Add permissions in `AndroidManifest.xml`:
  - `android.permission.INTERNET`
  - `android.permission.ACCESS_WIFI_STATE`
  - `android.permission.CHANGE_WIFI_MULTICAST_STATE`
  - `android.permission.ACCESS_NETWORK_STATE`
  - `android.permission.CAMERA` (for Scan QR)
- Hold a `WifiManager.MulticastLock` while discovery is active (release on pause/stop).
- Allow local HTTP cleartext traffic (`android:usesCleartextTraffic="true"` or a `network_security_config.xml` permitting HTTP on local subnets).
- Hold a high-performance / low-latency `WifiLock` during active transfers where supported.
- **Default save location:** Create or reuse `Download/LocalDrop` via `MediaStore` (`RELATIVE_PATH = Environment.DIRECTORY_DOWNLOADS + "/LocalDrop"`) or the Storage Access Framework, without requesting all-files access (`MANAGE_EXTERNAL_STORAGE`). In Settings, show the current **Save location**, allow choosing another folder, persist it without moving old files, and fall back to `Download/LocalDrop` with a user notice if the chosen folder becomes unavailable.
- **Device name:** Default to the phone model name (`Build.MODEL`), limit to 32 characters, reject empty values, and apply changes immediately to discovery packets and transfers.

---

## 6. LAN Media Streaming (PC ↔ Mobile, No Built-In Player)

Streaming reuses existing UDP `45454` discovery and the existing HTTP server on port `45455` (configurable). Existing file-transfer endpoints are unchanged.

### 6.1 Sender Endpoints & Request
1. **Serve media file:** `GET` and `HEAD /stream/<streamId>/<fileName>?key=<random key>`
   - Random `key` (24-byte `base64url`), verified with SHA-256 + constant-time comparison.
   - Serves **only** the exact registered file (strict filename match, no directory browsing or traversal) directly from disk via streaming (`fs.createReadStream`), never loaded whole into memory.
   - Sets `Accept-Ranges: bytes`, accurate `Content-Type`, `Content-Length`, `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`.
   - Full HTTP `Range` support:
     - No `Range` → `200 OK`
     - Valid single byte range (`bytes=start-end`, `bytes=start-`, `bytes=-suffix`) → `206 Partial Content` with `Content-Range: bytes start-end/total`
     - Invalid / out-of-bounds range → `416 Range Not Satisfiable`
   - Wrong/missing `key` → `403 Forbidden`; stopped, unknown stream, or mismatched filename → `404 Not Found`.
2. **Offer stream:** `POST /stream-request`
   ```json
   {
     "id": "<sender uuid>",
     "name": "<sender name>",
     "streamId": "<streamId>",
     "fileName": "movie.mp4",
     "size": 104857600,
     "mime": "video/mp4",
     "url": "http://<sender-ip>:45455/stream/<streamId>/movie.mp4?key=<random-key>"
   }
   ```
   - URL must be `http://` with an IPv4 host (or `localhost` in tests), path strictly matching `/stream/<streamId>/<fileName>`, and a `key` query parameter.

### 6.2 Receiver Behavior
- Prompt the user with **Accept** / **Decline** and a 30-second countdown.
  - **Accept** → `200 OK` `{ "accepted": true, "streamId": "..." }`
  - **Decline** → `403 Forbidden` `{ "accepted": false, "reason": "Stream declined by recipient." }`
  - **Expire after 30s** → `408 Request Timeout` `{ "accepted": false, "reason": "Stream request expired." }`
- After accepting:
  - **PC (this app):** Writes a temporary `.m3u` playlist (`#EXTM3U` + `#EXTINF` + URL) and opens it with the OS default media player via `shell.openPath()`. If no player can open it, shows an error suggesting installing **VLC media player**.
  - **Android (separate mobile repo):** Launch an `ACTION_VIEW` intent with the stream URL (`Uri.parse(url)`) and `mime` type (`setDataAndType(uri, mime)`). If no activity resolves (`ActivityNotFoundException`), show an error suggesting installing **VLC**.

### 6.3 Stop & Security
- Either side can stop at any time.
  - Sender **Stop** immediately disables the `/stream/...` URL, destroys active disk read streams, and notifies the receiver via `POST /stream-stop`.
  - Receiver **Stop** deletes the temporary `.m3u` (PC) and sends `POST /stream-stop` to the sender.
- `POST /stream-stop` body:
  ```json
  { "streamId": "<streamId>" }
  ```

### 6.4 Android Streaming Requirements (separate mobile repo)
- Keep serving HTTP streams while the screen is off using a **foreground service** (`foregroundServiceType="mediaPlayback"` or `dataSync` with persistent notification and a Stop action).
- Hold a partial `PowerManager.WakeLock` and high-performance `WifiManager.WifiLock` while a stream is actively served; release both when stopped.
- Keep local HTTP cleartext traffic enabled (`usesCleartextTraffic="true"` or local-subnet `network_security_config.xml`).

---

## 7. Pause & Auto-Resume on Dropped Connections

Replaces "delete partial files on connection failure". Partial `.localdrop.part` files are retained when a connection drops and deleted **only on explicit cancel or token expiry** (10 minutes).

### 7.1 Connection Drop Behavior
- **Receiver & Sender:** On an abrupt socket close/network drop mid-transfer:
  1. Keep `.localdrop.part` and `.localdrop.part.json` intact on disk (never delete partial files on failure).
  2. Enter `"paused"` state and show **"Waiting for connection"** in the UI.
  3. Keep the transfer `token` valid for **10 minutes** (`600,000 ms`) after disconnect.

### 7.2 Rediscovery & Resumption
1. When the devices rediscover each other (UDP discovery, unicast reply, `/hello`, or QR scan), match paused transfers by **device `id`** (`peer.id`), not IP—because DHCP/hotspot IPs may have changed.
2. For each uncompleted accepted file (completed files are **never** resent), sender calls:
   ```
   GET /upload-status?token=<token>&fileId=<fileId>
   ```
   Response (`200 OK`):
   ```json
   { "received": 524288 }
   ```
   (Returns `401` if the token expired or was cancelled.)
3. Sender resumes by appending from `received`:
   ```
   POST /upload?token=<token>&fileId=<fileId>&offset=<received>
   ```
   (Also compatible with `Content-Range: bytes <offset>-<size-1>/<size>`.)
4. Receiver opens `<finalPath>.localdrop.part`, writes starting at `offset`, hashes `[0, offset)` for SHA-256 continuity, and **verifies the final on-disk size (`stat.size === expectedSize`) before renaming/committing** to the final path.

### 7.3 Cancellation & Expiry
- **Cancel (`POST /cancel?token=<token>` or local cancel button):** Aborts active streams, invalidates the token, and **deletes** `.localdrop.part` + `.localdrop.part.json`.
- **10-minute expiry:** If no activity occurs within 10 minutes of disconnect, the receiver invalidates the token, **deletes** `.localdrop.part` + `.localdrop.json`, and marks the session failed.

### 7.4 Android Foreground Service (separate mobile repo)
- Keep a **foreground service** (`foregroundServiceType="dataSync"` with wake lock + Wi-Fi lock) running while transfers are active **or paused waiting for connection** (10-minute window) so Android does not suspend discovery or the HTTP server when the screen locks or switches apps.


