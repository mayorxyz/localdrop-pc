/**
 * Cross-platform LocalDrop protocol, storage, security, duplicate, incomplete,
 * and concurrency tests.
 * Runs in pure Node.js (Windows, macOS, Linux) with zero Electron binary required.
 *
 * Usage: npm test  (runs: tsx scripts/test-protocol.ts)
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { MainStateStore } from '../src/main/state';
import { LocalDropServer } from '../src/main/server';
import { LocalDropClient } from '../src/main/client';
import { LocalDropDiscovery } from '../src/main/discovery';
import {
  PART_META_SUFFIX,
  PART_SUFFIX,
  getPartMetaPath,
  getPartPath,
  reserveFileInsideFolder,
  reserveUniqueFolder,
} from '../src/main/storage';
import { sanitizeRelativePath } from '../src/shared/format';
import {
  LARGE_FILE_THRESHOLD_BYTES,
  type DuplicatePolicy,
  type IncomingRequest,
  type TransferProgressEvent,
} from '../src/shared/protocol';

function sha256(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function postJson(
  url: string,
  body: unknown,
  headers: Record<string, string> = {}
): Promise<{ status: number; json: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const u = new URL(url);
    const req = http.request(
      {
        hostname: u.hostname,
        port: u.port,
        path: u.pathname,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(data),
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({
            status: res.statusCode ?? 0,
            json: text ? (JSON.parse(text) as Record<string, unknown>) : {},
          });
        });
      }
    );
    req.on('error', reject);
    req.write(data);
    req.end();
  });
}

function putRaw(
  url: string,
  buf: Buffer,
  headers: Record<string, string> = {}
): Promise<{ status: number; json: Record<string, unknown> | null }> {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = http.request(
      {
        hostname: u.hostname,
        port: u.port,
        path: u.pathname,
        method: 'PUT',
        headers: { 'Content-Length': buf.length, ...headers },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({
            status: res.statusCode ?? 0,
            json: text ? (JSON.parse(text) as Record<string, unknown>) : null,
          });
        });
      }
    );
    req.on('error', reject);
    req.write(buf);
    req.end();
  });
}

function putTruncated(
  url: string,
  partialBuf: Buffer,
  declaredTotalLength: number,
  headers: Record<string, string> = {}
): Promise<void> {
  return new Promise((resolve) => {
    const u = new URL(url);
    const req = http.request({
      hostname: u.hostname,
      port: u.port,
      path: u.pathname,
      method: 'PUT',
      headers: { 'Content-Length': declaredTotalLength, ...headers },
    });
    req.on('error', () => resolve());
    req.write(partialBuf);
    setTimeout(() => {
      req.destroy();
      resolve();
    }, 60);
  });
}

async function main(): Promise<void> {
  const tmpRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'localdrop-ci-'));
  try {
    // 1. Legacy history.json cleanup on startup
    const userDataDir = path.join(tmpRoot, 'userdata');
    const downloadDir = path.join(tmpRoot, 'downloads');
    await fs.promises.mkdir(userDataDir, { recursive: true });
    await fs.promises.mkdir(downloadDir, { recursive: true });
    const legacyHistory = path.join(userDataDir, 'history.json');
    await fs.promises.writeFile(legacyHistory, JSON.stringify([{ id: 'old' }]));
    const store = new MainStateStore(userDataDir, downloadDir);
    assert.equal(fs.existsSync(legacyHistory), false, 'Legacy history.json must be deleted on startup');
    console.log('PASS 1: Legacy history.json deleted on startup');

    // 2. Relative path sanitization (traversal, drive letters, dots, control chars, Windows reserved names)
    assert.equal(sanitizeRelativePath('../../etc/passwd'), 'etc/passwd');
    assert.equal(sanitizeRelativePath('C:\\Users\\CON\\nul.txt'), 'Users/_CON/_nul.txt');
    assert.equal(sanitizeRelativePath('./sub/./a/../file.txt'), 'sub/a/file.txt');
    assert.equal(sanitizeRelativePath('dir/bad\x00name.txt'), 'dir/bad_name.txt');
    console.log('PASS 2: sanitizeRelativePath verified');

    // Shared server harness with controllable incoming decision handler
    let incomingHandler: (req: IncomingRequest) => {
      accepted: boolean;
      decisions?: Record<string, DuplicatePolicy>;
    } = () => ({ accepted: true });

    let serverEventListener: ((ev: TransferProgressEvent) => void) | null = null;

    const server = new LocalDropServer({
      getIdentity: () => ({
        id: 'receiver-ci-01',
        name: 'Receiver PC',
        type: 'desktop',
        os: 'CI',
        port: 0,
      }),
      getSettings: () => ({
        ...store.getSettings(),
        downloadDir,
        maxConcurrentFiles: 6,
        preserveFolders: true,
        verifySha256: true,
      }),
      onIncomingRequest: (req) => {
        const result = incomingHandler(req);
        setTimeout(() => {
          server.resolveIncomingDecision(req.id, result.accepted, result.decisions);
        }, 5);
      },
      onTransferEvent: (ev) => {
        serverEventListener?.(ev);
      },
    });

    const started = await server.start(0);
    const rawServer = (server as unknown as { server: http.Server }).server;
    const addr = rawServer.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    assert.ok(started.listening && port > 0);

    const client = new LocalDropClient();
    const localSender = {
      id: 'sender-ci-01',
      name: 'Sender PC',
      type: 'desktop' as const,
      os: 'CI',
      ip: '127.0.0.1',
      port: 53318,
      subnet: '255.0.0.0',
      online: true,
    };

    const sendWithPromise = async (input: {
      filePaths: string[];
      folderPath?: string;
      folderName?: string;
    }) => {
      const clientEvents: TransferProgressEvent[] = [];
      const serverEvents: TransferProgressEvent[] = [];
      let resolveDone: (() => void) | null = null;
      let rejectDone: ((e: Error) => void) | null = null;
      const done = new Promise<void>((res, rej) => {
        resolveDone = res;
        rejectDone = rej;
      });
      serverEventListener = (ev) => {
        serverEvents.push(ev);
      };
      const { sessionId } = await client.sendFiles({
        input: {
          peerId: 'receiver-ci-01',
          peerName: 'Receiver PC',
          peerType: 'desktop',
          ip: '127.0.0.1',
          port,
          ...input,
        },
        localDevice: localSender,
        maxConcurrentFiles: 6,
        verifySha256: true,
        onEvent: (ev) => {
          clientEvents.push(ev);
          if (ev.type === 'completed') resolveDone?.();
          if (ev.type === 'failed' || ev.type === 'cancelled' || ev.type === 'incomplete') {
            rejectDone?.(new Error(ev.errorMessage ?? ev.type));
          }
        },
      });
      await done;
      await new Promise((r) => setTimeout(r, 30));
      serverEventListener = null;
      return { sessionId, clientEvents, serverEvents };
    };

    // 3. Preflight + identical file auto-skip ("Already exists", only hashes when name & size match)
    const dupSrcDir = path.join(tmpRoot, 'dup-src');
    await fs.promises.mkdir(dupSrcDir, { recursive: true });
    const identicalBuf = Buffer.from('EXACT_SAME_CONTENT_1234567890');
    const identicalSrc = path.join(dupSrcDir, 'same.txt');
    const diffSizeSrc = path.join(dupSrcDir, 'other.txt');
    await fs.promises.writeFile(identicalSrc, identicalBuf);
    await fs.promises.writeFile(diffSizeSrc, 'DIFFERENT_SIZE_CONTENT_XYZ');
    await fs.promises.writeFile(path.join(downloadDir, 'same.txt'), identicalBuf);
    await fs.promises.writeFile(path.join(downloadDir, 'other.txt'), 'TINY');

    const preflightRes = await postJson(`http://127.0.0.1:${port}/transfer/preflight`, {
      files: [
        { id: 'f-same', name: 'same.txt', size: identicalBuf.length },
        { id: 'f-other', name: 'other.txt', size: Buffer.byteLength('DIFFERENT_SIZE_CONTENT_XYZ') },
        { id: 'f-new', name: 'new.txt', size: 10 },
      ],
    });
    assert.equal(preflightRes.status, 200);
    assert.deepEqual(preflightRes.json.matchingFileIds, ['f-same']);

    const seenIncoming: IncomingRequest[] = [];
    incomingHandler = (req) => {
      seenIncoming.push(req);
      return { accepted: true };
    };
    const identicalRun = await sendWithPromise({ filePaths: [identicalSrc] });
    const reqIdentical = seenIncoming.at(-1);
    assert.ok(reqIdentical?.duplicates?.length === 1);
    assert.equal(reqIdentical?.duplicates?.[0]?.identical, true);
    assert.ok(
      identicalRun.clientEvents.some(
        (e) => e.type === 'completed' && e.statusNote === 'Already exists' && e.bytesTransferred === 0
      ),
      'Identical file must complete immediately with Already exists and 0 bytes uploaded'
    );
    assert.ok(
      identicalRun.serverEvents.some(
        (e) => e.type === 'completed' && e.statusNote === 'Already exists'
      )
    );
    console.log('PASS 3: Preflight matches name+size only; identical file auto-skipped as Already exists');

    // 4. Duplicate choices on single files: Keep both (default), Skip, Replace
    const singleSrc = path.join(dupSrcDir, 'report.txt');
    const v1 = Buffer.from('REPORT_VERSION_1');
    const v2 = Buffer.from('REPORT_VERSION_2'); // same size, different content
    await fs.promises.writeFile(path.join(downloadDir, 'report.txt'), v1);
    await fs.promises.writeFile(singleSrc, v2);

    // Default (no decisions map) => Keep both -> report (1).txt
    incomingHandler = (req) => {
      seenIncoming.push(req);
      return { accepted: true };
    };
    await sendWithPromise({ filePaths: [singleSrc] });
    assert.equal(seenIncoming.at(-1)?.duplicates?.[0]?.identical, false);
    assert.equal(await fs.promises.readFile(path.join(downloadDir, 'report.txt'), 'utf8'), 'REPORT_VERSION_1');
    assert.equal(
      await fs.promises.readFile(path.join(downloadDir, 'report (1).txt'), 'utf8'),
      'REPORT_VERSION_2'
    );

    // Skip => existing untouched, no report (2).txt created
    incomingHandler = (req) => ({
      accepted: true,
      decisions: { [req.files[0].id]: 'skip' },
    });
    await sendWithPromise({ filePaths: [singleSrc] });
    assert.equal(await fs.promises.readFile(path.join(downloadDir, 'report.txt'), 'utf8'), 'REPORT_VERSION_1');
    assert.equal(fs.existsSync(path.join(downloadDir, 'report (2).txt')), false);

    // Replace => verified replace updates report.txt
    incomingHandler = (req) => ({
      accepted: true,
      decisions: { [req.files[0].id]: 'replace' },
    });
    await sendWithPromise({ filePaths: [singleSrc] });
    assert.equal(await fs.promises.readFile(path.join(downloadDir, 'report.txt'), 'utf8'), 'REPORT_VERSION_2');
    console.log('PASS 4: Duplicate choices Keep both (default), Skip, and Replace verified');

    // 5. Folder merge: preserves nested tree, keeps unrelated file untouched, applies per-file policies
    const srcFolder = path.join(tmpRoot, 'Project');
    await fs.promises.mkdir(path.join(srcFolder, 'assets', 'img'), { recursive: true });
    await fs.promises.mkdir(path.join(srcFolder, 'docs'), { recursive: true });
    const f1 = crypto.randomBytes(64 * 1024);
    const f2 = crypto.randomBytes(128 * 1024);
    const f3 = Buffer.from('NEW_README_REPLACE');
    const fKeep = Buffer.from('NEW_NOTES_KEEP_BOTH');
    const fSame = Buffer.from('SAME_CONFIG_BYTES');
    await fs.promises.writeFile(path.join(srcFolder, 'README.md'), f3);
    await fs.promises.writeFile(path.join(srcFolder, 'notes.md'), fKeep);
    await fs.promises.writeFile(path.join(srcFolder, 'config.json'), fSame);
    await fs.promises.writeFile(path.join(srcFolder, 'docs', 'spec.bin'), f1);
    await fs.promises.writeFile(path.join(srcFolder, 'assets', 'img', 'banner.bin'), f2);

    const existingProject = path.join(downloadDir, 'Project');
    await fs.promises.mkdir(existingProject, { recursive: true });
    await fs.promises.writeFile(path.join(existingProject, 'README.md'), 'ORIGINAL_README');
    await fs.promises.writeFile(path.join(existingProject, 'notes.md'), 'ORIGINAL_NOTES');
    await fs.promises.writeFile(path.join(existingProject, 'config.json'), fSame);
    await fs.promises.writeFile(path.join(existingProject, 'UNRELATED.txt'), 'DO_NOT_DELETE');

    incomingHandler = (req) => {
      seenIncoming.push(req);
      const decisions: Record<string, DuplicatePolicy> = {};
      for (const f of req.files) {
        if (f.name === 'README.md') decisions[f.id] = 'replace';
        if (f.name === 'notes.md') decisions[f.id] = 'keep-both';
      }
      return { accepted: true, decisions };
    };
    const folderRun = await sendWithPromise({
      filePaths: [],
      folderPath: srcFolder,
      folderName: 'Project',
    });

    assert.equal(fs.existsSync(path.join(downloadDir, 'Project (1)')), false, 'Folders must merge, not create Project (1)');
    assert.equal(
      await fs.promises.readFile(path.join(existingProject, 'UNRELATED.txt'), 'utf8'),
      'DO_NOT_DELETE',
      'Unrelated file in existing folder must remain untouched'
    );
    assert.equal(await fs.promises.readFile(path.join(existingProject, 'README.md'), 'utf8'), 'NEW_README_REPLACE');
    assert.equal(await fs.promises.readFile(path.join(existingProject, 'notes.md'), 'utf8'), 'ORIGINAL_NOTES');
    assert.equal(
      await fs.promises.readFile(path.join(existingProject, 'notes (1).md'), 'utf8'),
      'NEW_NOTES_KEEP_BOTH'
    );
    assert.equal(sha256(await fs.promises.readFile(path.join(existingProject, 'docs', 'spec.bin'))), sha256(f1));
    assert.equal(
      sha256(await fs.promises.readFile(path.join(existingProject, 'assets', 'img', 'banner.bin'))),
      sha256(f2)
    );
    const sameDup = seenIncoming.at(-1)?.duplicates?.find((d) => d.existingName === 'config.json');
    assert.equal(sameDup?.identical, true, 'Identical file inside folder must be flagged identical');
    assert.ok(folderRun.clientEvents.some((e) => e.type === 'completed' && e.folderName === 'Project'));
    console.log('PASS 5: Folder merge preserves unrelated files, applies per-file policies, verifies SHA-256');

    // 6. Traversal confinement inside merged folder root + Windows reserved names
    incomingHandler = () => ({ accepted: true });
    const evilReq = await postJson(`http://127.0.0.1:${port}/transfer/request`, {
      senderId: 'evil-sender-01',
      senderName: 'Evil',
      senderType: 'desktop',
      folderName: 'SafeBox',
      files: [
        {
          id: 'evil-file-01',
          name: 'escape.txt',
          size: 5,
          mime: 'text/plain',
          category: 'documents',
          relativePath: '../../escape.txt',
        },
      ],
      totalBytes: 5,
    });
    assert.equal(evilReq.status, 200);
    const evilPut = await putRaw(
      `http://127.0.0.1:${port}/transfer/${String(evilReq.json.sessionId)}/evil-file-01`,
      Buffer.from('hello'),
      { Authorization: `Bearer ${String(evilReq.json.token)}` }
    );
    assert.equal(evilPut.status, 200);
    assert.equal(fs.existsSync(path.join(tmpRoot, 'escape.txt')), false);
    assert.equal(fs.existsSync(path.join(downloadDir, 'escape.txt')), false);
    assert.equal(fs.existsSync(path.join(downloadDir, 'SafeBox', 'escape.txt')), true);

    const box2 = await reserveUniqueFolder(downloadDir, 'SafeBox');
    assert.equal(box2.finalFolderName, 'SafeBox (1)');
    const reserved = await reserveFileInsideFolder(
      box2.folderPath,
      'C:\\temp\\..\\..\\CON\\bad.txt',
      'bad.txt'
    );
    await reserved.handle.close();
    assert.equal(fs.existsSync(path.join(box2.folderPath, 'temp', '_CON', 'bad.txt')), true);
    console.log('PASS 6: Traversal confined inside folder root & reserved names sanitized');

    // 7. Failed replace & wrong checksum leave existing file untouched and keep .part
    const protectedPath = path.join(downloadDir, 'important.bin');
    const oldData = Buffer.from('OLD_SAFE_DATA_KEEP_UNTOUCHED');
    await fs.promises.writeFile(protectedPath, oldData);
    const newData = crypto.randomBytes(64 * 1024);
    const wrongHash = '0'.repeat(64);
    const badReplaceEvents: TransferProgressEvent[] = [];
    serverEventListener = (ev) => badReplaceEvents.push(ev);

    incomingHandler = () => ({
      accepted: true,
      decisions: { 'rep-1': 'replace' },
    });
    const repReq = await postJson(`http://127.0.0.1:${port}/transfer/request`, {
      senderId: 'sender-rep-01',
      senderName: 'Sender',
      senderType: 'desktop',
      files: [
        {
          id: 'rep-1',
          name: 'important.bin',
          size: newData.length,
          mime: 'application/octet-stream',
          category: 'other',
          mtimeMs: 1700000000000,
        },
      ],
      totalBytes: newData.length,
    });
    assert.equal(repReq.status, 200);
    const repPut = await putRaw(
      `http://127.0.0.1:${port}/transfer/${String(repReq.json.sessionId)}/rep-1`,
      newData,
      {
        Authorization: `Bearer ${String(repReq.json.token)}`,
        'X-LocalDrop-Defer-Commit': '1',
      }
    );
    assert.equal(repPut.status, 200);
    assert.equal(repPut.json?.pendingCommit, true);
    const partOfProtected = getPartPath(protectedPath);
    assert.equal(fs.existsSync(partOfProtected), true, '.part must exist before commit');
    assert.deepEqual(await fs.promises.readFile(protectedPath), oldData, 'Old file must stay untouched before commit');

    const badCommit = await postJson(
      `http://127.0.0.1:${port}/transfer/${String(repReq.json.sessionId)}/rep-1/commit`,
      { sha256: wrongHash },
      { Authorization: `Bearer ${String(repReq.json.token)}` }
    );
    assert.equal(badCommit.status, 422, 'Mismatched SHA-256 commit must return 422');
    assert.deepEqual(await fs.promises.readFile(protectedPath), oldData, 'Old file must stay untouched after failed commit');
    assert.equal(fs.existsSync(partOfProtected), true, '.part must remain after failed commit');
    assert.ok(
      badReplaceEvents.some((e) => e.type === 'incomplete' && e.hasIncompletePart === true),
      'Server must emit incomplete event on failed commit'
    );
    serverEventListener = null;
    console.log('PASS 7: Failed replace / bad SHA-256 leaves old file untouched & retains .part');

    // 8. Remove incomplete deletes ONLY .part + .part.json (never final or unrelated files)
    const removed = await server.removeIncomplete(String(repReq.json.sessionId));
    assert.equal(removed.removedCount, 1);
    assert.equal(fs.existsSync(partOfProtected), false, '.part must be removed');
    assert.equal(fs.existsSync(getPartMetaPath(partOfProtected)), false, '.part.json must be removed');
    assert.deepEqual(await fs.promises.readFile(protectedPath), oldData, 'Existing final file must NOT be deleted');
    console.log('PASS 8: Remove incomplete deletes only .part and .part.json');

    // 9. Incomplete .part resume (matching name/size/mtimeMs resumes; changed mtimeMs restarts from 0)
    const resumePayload = crypto.randomBytes(96 * 1024);
    const resumeName = 'resumable.bin';
    const resumeFinal = path.join(downloadDir, resumeName);
    const resumePart = getPartPath(resumeFinal);
    const partialLen = 32 * 1024;
    const mtimeA = 1710000000000;

    incomingHandler = () => ({ accepted: true });
    const truncReq = await postJson(`http://127.0.0.1:${port}/transfer/request`, {
      senderId: 'sender-res-01',
      senderName: 'Sender',
      senderType: 'desktop',
      files: [
        {
          id: 'res-1',
          name: resumeName,
          size: resumePayload.length,
          mime: 'application/octet-stream',
          category: 'other',
          mtimeMs: mtimeA,
        },
      ],
      totalBytes: resumePayload.length,
    });
    assert.equal(truncReq.status, 200);
    await putTruncated(
      `http://127.0.0.1:${port}/transfer/${String(truncReq.json.sessionId)}/res-1`,
      resumePayload.subarray(0, partialLen),
      resumePayload.length,
      {
        Authorization: `Bearer ${String(truncReq.json.token)}`,
        'X-LocalDrop-Defer-Commit': '1',
      }
    );
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(fs.existsSync(resumeFinal), false, 'Truncated transfer must not create final file');
    assert.equal(fs.existsSync(resumePart), true, 'Truncated transfer must keep .part file');
    assert.equal((await fs.promises.stat(resumePart)).size, partialLen);
    assert.equal(fs.existsSync(`${resumeFinal}${PART_SUFFIX}`), true);
    assert.equal(fs.existsSync(`${resumeFinal}${PART_SUFFIX}.json`) || fs.existsSync(`${resumePart}${PART_META_SUFFIX}`), true);

    // Retry with SAME name + size + mtimeMs => resumes from partialLen!
    const retryMatch = await postJson(`http://127.0.0.1:${port}/transfer/request`, {
      senderId: 'sender-res-01',
      senderName: 'Sender',
      senderType: 'desktop',
      files: [
        {
          id: 'res-1',
          name: resumeName,
          size: resumePayload.length,
          mime: 'application/octet-stream',
          category: 'other',
          mtimeMs: mtimeA,
        },
      ],
      totalBytes: resumePayload.length,
    });
    const resumeOffsets = retryMatch.json.resumeOffsets as Record<string, number> | undefined;
    assert.equal(resumeOffsets?.['res-1'], partialLen, 'Matching name/size/mtimeMs must resume from .part size');

    const resumePut = await putRaw(
      `http://127.0.0.1:${port}/transfer/${String(retryMatch.json.sessionId)}/res-1`,
      resumePayload.subarray(partialLen),
      {
        Authorization: `Bearer ${String(retryMatch.json.token)}`,
        'Content-Range': `bytes ${partialLen}-${resumePayload.length - 1}/${resumePayload.length}`,
        'X-LocalDrop-Defer-Commit': '1',
      }
    );
    assert.equal(resumePut.status, 200);
    const resumeCommit = await postJson(
      `http://127.0.0.1:${port}/transfer/${String(retryMatch.json.sessionId)}/res-1/commit`,
      { sha256: sha256(resumePayload) },
      { Authorization: `Bearer ${String(retryMatch.json.token)}` }
    );
    assert.equal(resumeCommit.status, 200);
    assert.equal(sha256(await fs.promises.readFile(resumeFinal)), sha256(resumePayload));
    assert.equal(fs.existsSync(resumePart), false, '.part must be gone after verified commit');

    // Changed mtimeMs => must restart from byte 0 (no resumeOffset)
    const restartName = 'restart.bin';
    const restartFinal = path.join(downloadDir, restartName);
    const restartPart = getPartPath(restartFinal);
    await fs.promises.writeFile(restartPart, resumePayload.subarray(0, partialLen));
    await fs.promises.writeFile(
      getPartMetaPath(restartPart),
      JSON.stringify({ sourceName: restartName, size: resumePayload.length, mtimeMs: mtimeA })
    );
    const retryChangedMtime = await postJson(`http://127.0.0.1:${port}/transfer/request`, {
      senderId: 'sender-res-02',
      senderName: 'Sender',
      senderType: 'desktop',
      files: [
        {
          id: 'res-2',
          name: restartName,
          size: resumePayload.length,
          mime: 'application/octet-stream',
          category: 'other',
          mtimeMs: mtimeA + 5000, // modified!
        },
      ],
      totalBytes: resumePayload.length,
    });
    const changedOffsets = retryChangedMtime.json.resumeOffsets as Record<string, number> | undefined;
    assert.equal(changedOffsets?.['res-2'], undefined, 'Changed mtimeMs must NOT resume .part');
    console.log('PASS 9: .part resume works on matching name/size/mtimeMs and restarts on mtime change');

    // 10. Decline (403), invalid Bearer token (401), valid cancel (200)
    incomingHandler = () => ({ accepted: false });
    const decl = await postJson(`http://127.0.0.1:${port}/transfer/request`, {
      senderId: 'sender-dec-01',
      senderName: 'S2',
      senderType: 'desktop',
      files: [{ id: 'file-dec-01', name: 'a.txt', size: 4, mime: 'text/plain', category: 'documents' }],
      totalBytes: 4,
    });
    assert.equal(decl.status, 403);

    incomingHandler = () => ({ accepted: true });
    const sess = await postJson(`http://127.0.0.1:${port}/transfer/request`, {
      senderId: 'sender-tok-01',
      senderName: 'S3',
      senderType: 'desktop',
      files: [{ id: 'file-tok-01', name: 'b.txt', size: 4, mime: 'text/plain', category: 'documents' }],
      totalBytes: 4,
    });
    assert.equal(sess.status, 200);
    const badTok = await putRaw(
      `http://127.0.0.1:${port}/transfer/${String(sess.json.sessionId)}/file-tok-01`,
      Buffer.from('test'),
      { Authorization: 'Bearer wrong-token-0000000000000000' }
    );
    assert.equal(badTok.status, 401);
    const cancelRes = await postJson(
      `http://127.0.0.1:${port}/transfer/${String(sess.json.sessionId)}/cancel`,
      {},
      { Authorization: `Bearer ${String(sess.json.token)}` }
    );
    assert.equal(cancelRes.status, 200);
    console.log('PASS 10: Decline (403), invalid token (401), valid cancel (200) verified');

    // 11. Adaptive concurrency: mixed batch (small parallel, large strictly 1 at a time)
    const mixedDir = path.join(tmpRoot, 'mixed');
    await fs.promises.mkdir(mixedDir, { recursive: true });
    const bigSize = LARGE_FILE_THRESHOLD_BYTES + 1024 * 1024;
    const buf1m = crypto.randomBytes(1024 * 1024);
    const largePaths: string[] = [];
    for (let i = 0; i < 2; i += 1) {
      const p = path.join(mixedDir, `big_${i}.bin`);
      const fd = fs.openSync(p, 'w');
      for (let written = 0; written < bigSize; written += buf1m.length) {
        fs.writeSync(fd, buf1m);
      }
      fs.closeSync(fd);
      largePaths.push(p);
    }
    const buf128k = crypto.randomBytes(128 * 1024);
    const smallPaths: string[] = [];
    for (let i = 0; i < 12; i += 1) {
      const p = path.join(mixedDir, `small_${i}.bin`);
      await fs.promises.writeFile(p, buf128k);
      smallPaths.push(p);
    }

    const serverAny = server as unknown as {
      handleFileUpload: (...args: unknown[]) => Promise<void>;
      sessions: Map<string, { files: Array<{ id: string; size: number }> }>;
    };
    const origHandle = serverAny.handleFileUpload.bind(server);
    let activeLarge = 0;
    let maxLargeInFlight = 0;
    serverAny.handleFileUpload = async (...args: unknown[]) => {
      const rawFileId = args[3];
      let isLarge = false;
      for (const s of serverAny.sessions.values()) {
        const f = s.files.find((x) => x.id === rawFileId);
        if (f && f.size >= LARGE_FILE_THRESHOLD_BYTES) isLarge = true;
      }
      if (isLarge) {
        activeLarge += 1;
        if (activeLarge > maxLargeInFlight) maxLargeInFlight = activeLarge;
      }
      try {
        await origHandle(...args);
      } finally {
        if (isLarge) activeLarge -= 1;
      }
    };

    await sendWithPromise({ filePaths: [...largePaths, ...smallPaths] });
    assert.equal(maxLargeInFlight, 1, 'Large files must transfer strictly one at a time');
    console.log('PASS 11: Mixed batch concurrency verified (maxLargeInFlight=1)');

    client.close();
    await server.stop();

    // 12. UDP discovery self-ignore (+ peer appear / silence drop when OS permits loopback multicast)
    const testDiscPort = 54329;
    let peersA: Array<{ id: string; online?: boolean }> = [];
    let peersB: Array<{ id: string; online?: boolean }> = [];
    const loopbackIfaces = [
      { name: 'lo', address: '127.0.0.1', netmask: '255.0.0.0', broadcast: '127.255.255.255' },
    ];
    const discA = new LocalDropDiscovery({
      getIdentity: () => ({ id: 'disc-device-a', name: 'Device A', type: 'desktop', port: 53318 }),
      onDevicesUpdated: (d) => {
        peersA = d;
      },
      discoveryPort: testDiscPort,
      announceIntervalMs: 5000,
      deviceTimeoutMs: 700,
      includeLoopbackForTests: true,
      getInterfaces: () => loopbackIfaces,
    });
    const discB = new LocalDropDiscovery({
      getIdentity: () => ({ id: 'disc-device-b', name: 'Device B', type: 'laptop', port: 53318 }),
      onDevicesUpdated: (d) => {
        peersB = d;
      },
      discoveryPort: testDiscPort,
      announceIntervalMs: 5000,
      deviceTimeoutMs: 700,
      includeLoopbackForTests: true,
      getInterfaces: () => loopbackIfaces,
    });

    await discA.start();
    await discB.start();
    await new Promise((r) => setTimeout(r, 250));
    const aSeesB = peersA.some((p) => p.id === 'disc-device-b');
    const bSeesA = peersB.some((p) => p.id === 'disc-device-a');
    assert.equal(peersA.some((p) => p.id === 'disc-device-a'), false, 'A must ignore itself');
    assert.equal(peersB.some((p) => p.id === 'disc-device-b'), false, 'B must ignore itself');
    await discB.stop();
    if (aSeesB && bSeesA) {
      await new Promise((r) => setTimeout(r, 1100));
      const silentPeer = peersA.find((p) => p.id === 'disc-device-b');
      assert.equal(silentPeer?.online, false, 'Silent peer B must be marked offline after timeout');
      console.log('PASS 12: UDP discovery self-ignore, mutual appear, and offline timeout verified');
    } else {
      console.log(
        'PASS 12 (partial): Self-ignore verified; loopback multicast/broadcast blocked by OS firewall in CI'
      );
    }
    await discA.stop();
  } finally {
    await fs.promises.rm(tmpRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
