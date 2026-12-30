# LocalDrop Protocol Changes — Duplicate & Incomplete File Handling

All changes below are **backward compatible** with protocol `v1` (`PROTOCOL_VERSION = 1`). Existing peers that do not implement the new optional endpoints, headers, or fields continue to work without errors.

---

## 1. Duplicate Pre-Check (`POST /transfer/preflight`)

Avoids hashing large files unless a file with the same target path and exact byte size already exists on the receiver.

- **Endpoint:** `POST /transfer/preflight` (optional; no auth required)
- **Request JSON:**
  ```json
  {
    "folderName": "OptionalFolder",
    "files": [
      {
        "id": "file_1",
        "name": "photo.jpg",
        "size": 1048576,
        "relativePath": "sub/photo.jpg"
      }
    ]
  }
  ```
- **Response JSON (`200 OK`):**
  ```json
  {
    "matchingFileIds": ["file_1"]
  }
  ```
- **Sender rule:** Hash **only** files whose `id` is in `matchingFileIds` before calling `POST /transfer/request`. If a receiver returns `404` / `405` (older peer), skip preflight and send `POST /transfer/request` directly without pre-hashing.

---

## 2. Optional `mtimeMs` on `FileMeta`

Used to verify that a source file has not changed before resuming an incomplete `.part` download.

```json
{
  "id": "file_1",
  "name": "video.mp4",
  "size": 52428800,
  "mime": "video/mp4",
  "category": "video",
  "sha256": "<optional 64-char hex>",
  "relativePath": "Optional/video.mp4",
  "mtimeMs": 1735584000000
}
```

- `mtimeMs` is optional (`number`, integer milliseconds since Unix epoch).
- If omitted by an older sender, receivers must **not** resume a `.part` file and should restart from byte `0`.

---

## 3. Duplicate Detection & Folder Merging (`POST /transfer/request`)

When a receiver handles `POST /transfer/request`:

- **Folder merge rule:** Do **not** rename an existing folder to `Folder (1)`. Merge incoming files into `<downloadDir>/<folderName>/`, resolving duplicates per file. **Never delete or modify unrelated files** already inside the existing folder.
- **Identical file rule:** When an existing target file matches **both** name/path **and** exact byte size, and the sender included `file.sha256`:
  - Compute SHA-256 of the existing local file.
  - If hashes match, mark the file as `identical: true` and **auto-skip** it (status shown as `"Already exists"`).
  - Never hash existing local files whose name or size does not match.
- **Non-identical duplicates:** Prompt the receiver with:
  - **Keep both** (default): save as `name (1).ext` (skipping existing final and `.part` files).
  - **Skip**: keep the existing file untouched.
  - **Replace**: stage into a temporary `.part` file and replace the existing file **only after** both size and SHA-256 are verified.
  - Provide an **Apply to all** option when 2 or more non-identical duplicates exist.

---

## 4. Extended Accept Response (`POST /transfer/request` -> `200 OK`)

All new response fields are optional:

```json
{
  "accepted": true,
  "sessionId": "sess_abc123",
  "token": "<bearer-token>",
  "acceptedFileIds": ["file_2"],
  "skippedFileIds": ["file_1", "file_3"],
  "alreadyExistsFileIds": ["file_1"],
  "resumeOffsets": {
    "file_2": 4194304
  }
}
```

- `skippedFileIds`: Files not uploaded (includes user-skipped and identical auto-skipped files).
- `alreadyExistsFileIds`: Subset of `skippedFileIds` that were identical (same size + SHA-256) so the sender can display `"Already exists"`.
- `resumeOffsets`: Map of `fileId -> byteOffset` for valid resumable `.part` files.
- **Zero files to upload:** If `acceptedFileIds` is empty (all skipped / already exist), return `200 OK` with `acceptedFileIds: []`. The sender must treat the transfer as completed without sending any `PUT` requests.

---

## 5. Temporary `.part` Staging, Resume & Safe Commit

### 5.1 Staging & Sidecar Metadata
- Receive file bytes into `<finalPath>.localdrop.part`.
- Store sidecar metadata at `<finalPath>.localdrop.part.json`:
  ```json
  {
    "sourceName": "video.mp4",
    "relativePath": "sub/video.mp4",
    "size": 52428800,
    "mtimeMs": 1735584000000
  }
  ```
- **Resume rule:** Resume from `partStat.size` **only** when:
  1. `0 < partStat.size < file.size`
  2. `sidecar.sourceName === file.name`
  3. `sidecar.size === file.size`
  4. `sidecar.mtimeMs === file.mtimeMs` (both present)
  5. `sidecar.relativePath === file.relativePath` (or both empty)
  Otherwise truncate and restart from byte `0`.

### 5.2 Resumed `PUT /transfer/:session/:fileId`
When `resumeOffsets[fileId] > 0`:
- Sender hashes local bytes `[0, offset)` first to seed its running SHA-256 state, then streams bytes `[offset, size)`.
- Sender sends headers:
  - `Authorization: Bearer <token>`
  - `Content-Range: bytes <offset>-<size-1>/<size>`
  - `Content-Length: <size - offset>`
  - `X-LocalDrop-Defer-Commit: 1` (optional; see 5.3)
- Receiver verifies the existing `.part` size matches `<offset>`, hashes `.part` bytes `[0, offset)` to seed its running SHA-256 state, appends incoming bytes, and checks final byte count.

### 5.3 Deferred Commit (`POST /transfer/:session/:fileId/commit`)
When replacing or verifying integrity, the sender includes header `X-LocalDrop-Defer-Commit: 1` on `PUT`:
- Receiver writes and flushes `.part` and responds `200 OK` with `{ "ok": true, "pendingCommit": true, "bytesReceived": <size>, "sha256": "<hex>" }` **without renaming** the `.part` file yet.
- Sender then calls:
  - **Endpoint:** `POST /transfer/:session/:fileId/commit`
  - **Headers:** `Authorization: Bearer <token>`, `Content-Type: application/json`
  - **Request JSON:** `{ "sha256": "<64-char hex>" }`
- Receiver verifies **both**:
  1. On-disk `.part` file size equals `file.size`
  2. Receiver-computed SHA-256 equals `body.sha256` (or `file.sha256`)
- Only if both pass does the receiver atomically rename `.part` to the final path (using a reversible backup swap on Windows if the target already exists) and remove `.part.json`.
- If verification fails, receiver returns `422 Unprocessable Entity`, leaves the `.part` file for inspection/removal, and leaves any existing final file completely untouched.

### 5.4 Failure & Removal Semantics
- On disconnect, cancellation mid-stream, or verification failure, keep the `.part` file (and `.part.json`) and report status **`incomplete`** with **Retry** and **Remove** actions.
- **Remove** deletes **only** files ending in `.localdrop.part` (and their matching `.localdrop.part.json`) inside the configured download folder. Existing final files and unrelated folder files are never touched.

---

## 6. Backward Compatibility Matrix

| Sender | Receiver | Behavior |
|---|---|---|
| Old | New | Skips `/preflight`. Receiver still stages into `.part`, checks `file.sha256` if sent, and atomically renames at end of `PUT` (no `/commit` call required). No resume (since `mtimeMs` omitted). |
| New | Old | `/preflight` fails gracefully and sender skips pre-hashing. Old receiver ignores unknown fields (`mtimeMs`, `X-LocalDrop-Defer-Commit`) and finishes cleanly inside `PUT`. |
| New | New | Full preflight, identical `"Already exists"` auto-skip, folder merge, per-file Replace/Skip/Keep both, `.part` resume on matching `name`/`size`/`mtimeMs`, and deferred `/commit` SHA-256 verification before replace. |
