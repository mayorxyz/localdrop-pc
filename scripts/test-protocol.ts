/**
 * Cross-platform localdrop protocol, storage, security, duplicate,
 * incomplete, QR pairing, concurrency, and UDP discovery tests.
 * Runs in pure Node.js (Windows, macOS, Linux) with zero Electron binary required.
 *
 * Usage: npm test  (runs: tsx scripts/test-protocol.ts)
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import dgram from 'node:dgram';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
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
import { EventEmitter } from 'node:events';
import {
  buildStreamPlayerState,
  cleanupStreamPlaylist,
  createTempM3uPlaylist,
  detectInstalledStreamPlayers,
  isLocalDropStreamUrl,
  launchPlayerWithUrl,
  resolveStreamPlayer,
} from '../src/main/streamPlayer';
import { sanitizeRelativePath } from '../src/shared/format';
import {
  APP_ID,
  DEVICE_NAME_MAX_LENGTH,
  DISCOVERY_PORT,
  LARGE_FILE_THRESHOLD_BYTES,
  MAX_TEXT_MESSAGE_BYTES,
  PROTOCOL_VERSION,
  SettingsSchema,
  type AutoAcceptedEvent,
  type AutoReceiveMode,
  type DuplicatePolicy,
  type IncomingRequest,
  type IncomingStreamRequest,
  type PeerDevice,
  type StreamEvent,
  type TextMessage,
  type TransferProgressEvent,
} from '../src/shared/protocol';

function sha256(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function getJson(url: string): Promise<{ status: number; json: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({
          status: res.statusCode ?? 0,
          json: text ? (JSON.parse(text) as Record<string, unknown>) : {},
        });
      });
    });
    req.on('error', reject);
  });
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
        path: `${u.pathname}${u.search}`,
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

function postRaw(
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
        path: `${u.pathname}${u.search}`,
        method: 'POST',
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

function postTruncated(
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
      path: `${u.pathname}${u.search}`,
      method: 'POST',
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

function findUnusedLocalPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = http.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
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
    const helloPeers: PeerDevice[] = [];
    let boundPort = 0;

    const server = new LocalDropServer({
      getIdentity: () => ({
        id: 'receiver-ci-01',
        name: 'Receiver PC',
        type: 'desktop',
        os: 'CI',
        port: boundPort,
      }),
      getSettings: () => ({
        ...store.getSettings(),
        downloadDir,
        maxConcurrentFiles: 6,
        preserveFolders: true,
        verifySha256: true,
        autoReceive: 'off',
      }),
      onIncomingRequest: (req) => {
        const result = incomingHandler(req);
        setTimeout(() => {
          server.resolveIncomingDecision(req.id, result.accepted, result.decisions);
        }, 5);
      },
      onPeerHello: (peer) => {
        helloPeers.push(peer);
      },
      onTransferEvent: (ev) => {
        serverEventListener?.(ev);
      },
    });

    const started = await server.start(0);
    const rawServer = (server as unknown as { server: http.Server }).server;
    const addr = rawServer.address();
    boundPort = typeof addr === 'object' && addr ? addr.port : 0;
    assert.ok(started.listening && boundPort > 0);
    const port = boundPort;

    const client = new LocalDropClient();
    const localSender = {
      id: 'sender-ci-01',
      name: 'Sender PC',
      type: 'desktop' as const,
      os: 'CI',
      ip: '127.0.0.1',
      ips: ['127.0.0.1'],
      port: 45455,
      subnet: '255.0.0.0',
      online: true,
    };

    // 3. GET /info returns exact localdrop discovery JSON
    const infoRes = await getJson(`http://127.0.0.1:${port}/info`);
    assert.equal(infoRes.status, 200);
    assert.deepEqual(infoRes.json, {
      app: APP_ID,
      v: PROTOCOL_VERSION,
      id: 'receiver-ci-01',
      name: 'Receiver PC',
      type: 'pc',
      port,
    });
    console.log('PASS 3: GET /info returns exact localdrop discovery JSON');

    // 4. QR fallback: connectByQr tries multiple IPs via GET /info, then sends POST /hello
    const deadPort = await findUnusedLocalPort();
    assert.ok(deadPort > 0);
    const qrPayload = JSON.stringify({
      app: APP_ID,
      ips: ['192.0.2.1', '127.0.0.1'], // 192.0.2.1 is TEST-NET-1 (unreachable), fallback to loopback
      port,
      id: 'receiver-ci-01',
      name: 'Receiver PC',
    });
    const qrPeer = await client.connectByQr(qrPayload, localSender);
    assert.equal(qrPeer.id, 'receiver-ci-01');
    assert.equal(qrPeer.ip, '127.0.0.1');
    assert.equal(qrPeer.port, port);
    assert.equal(qrPeer.source, 'qr');
    assert.equal(helloPeers.length, 1, 'POST /hello must notify receiver');
    assert.equal(helloPeers[0].id, 'sender-ci-01');
    assert.equal(helloPeers[0].name, 'Sender PC');
    assert.equal(helloPeers[0].source, 'qr');
    await assert.rejects(
      () => client.connectByQr(JSON.stringify({ app: 'other', ips: ['127.0.0.1'], port, id: 'x', name: 'X' }), localSender),
      /not a valid localdrop/
    );
    await assert.rejects(
      () => client.connectByQr(JSON.stringify({ app: APP_ID, ips: ['127.0.0.1'], port, id: localSender.id, name: 'Self' }), localSender),
      /belongs to this device/
    );
    console.log('PASS 4: QR fallback (multi-IP GET /info + POST /hello mutual pairing) verified');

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
        autoReceive: 'off',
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

    // 5. Preflight + identical file auto-skip ("Already exists", only hashes when name & size match)
    const dupSrcDir = path.join(tmpRoot, 'dup-src');
    await fs.promises.mkdir(dupSrcDir, { recursive: true });
    const identicalBuf = Buffer.from('EXACT_SAME_CONTENT_1234567890');
    const identicalSrc = path.join(dupSrcDir, 'same.txt');
    const diffSizeSrc = path.join(dupSrcDir, 'other.txt');
    await fs.promises.writeFile(identicalSrc, identicalBuf);
    await fs.promises.writeFile(diffSizeSrc, 'DIFFERENT_SIZE_CONTENT_XYZ');
    await fs.promises.writeFile(path.join(downloadDir, 'same.txt'), identicalBuf);
    await fs.promises.writeFile(path.join(downloadDir, 'other.txt'), 'TINY');

    const preflightRes = await postJson(`http://127.0.0.1:${port}/preflight`, {
      files: [
        { fileId: 'f-same', name: 'same.txt', size: identicalBuf.length },
        { fileId: 'f-other', name: 'other.txt', size: Buffer.byteLength('DIFFERENT_SIZE_CONTENT_XYZ') },
        { fileId: 'f-new', name: 'new.txt', size: 10 },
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
    console.log('PASS 5: Preflight matches name+size only; identical file auto-skipped as Already exists');

    // 6. Duplicate choices on single files: Keep both (default), Skip, Replace
    const singleSrc = path.join(dupSrcDir, 'report.txt');
    const v1 = Buffer.from('REPORT_VERSION_1');
    const v2 = Buffer.from('REPORT_VERSION_2'); // same size, different content
    await fs.promises.writeFile(path.join(downloadDir, 'report.txt'), v1);
    await fs.promises.writeFile(singleSrc, v2);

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

    incomingHandler = (req) => ({
      accepted: true,
      decisions: { [req.files[0].id]: 'skip' },
    });
    await sendWithPromise({ filePaths: [singleSrc] });
    assert.equal(await fs.promises.readFile(path.join(downloadDir, 'report.txt'), 'utf8'), 'REPORT_VERSION_1');
    assert.equal(fs.existsSync(path.join(downloadDir, 'report (2).txt')), false);

    incomingHandler = (req) => ({
      accepted: true,
      decisions: { [req.files[0].id]: 'replace' },
    });
    await sendWithPromise({ filePaths: [singleSrc] });
    assert.equal(await fs.promises.readFile(path.join(downloadDir, 'report.txt'), 'utf8'), 'REPORT_VERSION_2');
    console.log('PASS 6: Duplicate choices Keep both (default), Skip, and Replace verified');

    // 7. Folder merge: preserves nested tree, keeps unrelated file untouched, applies per-file policies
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
    console.log('PASS 7: Folder merge preserves unrelated files, applies per-file policies, verifies SHA-256');

    // 8. Traversal confinement inside merged folder root + Windows reserved names
    incomingHandler = () => ({ accepted: true });
    const evilReq = await postJson(`http://127.0.0.1:${port}/request`, {
      id: 'evil-sender-01',
      name: 'Evil',
      type: 'pc',
      folderName: 'SafeBox',
      files: [
        {
          fileId: 'evil-file-01',
          name: 'escape.txt',
          size: 5,
          relativePath: '../../escape.txt',
        },
      ],
    });
    assert.equal(evilReq.status, 200);
    const evilUpload = await postRaw(
      `http://127.0.0.1:${port}/upload?token=${encodeURIComponent(String(evilReq.json.token))}&fileId=evil-file-01`,
      Buffer.from('hello')
    );
    assert.equal(evilUpload.status, 200);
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
    console.log('PASS 8: Traversal confined inside folder root & reserved names sanitized');

    // 9. Failed replace & wrong checksum leave existing file untouched and keep .part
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
    const repReq = await postJson(`http://127.0.0.1:${port}/request`, {
      id: 'sender-rep-01',
      name: 'Sender',
      type: 'pc',
      files: [
        {
          fileId: 'rep-1',
          name: 'important.bin',
          size: newData.length,
          mtimeMs: 1700000000000,
        },
      ],
    });
    assert.equal(repReq.status, 200);
    const repTok = String(repReq.json.token);
    const repUpload = await postRaw(
      `http://127.0.0.1:${port}/upload?token=${encodeURIComponent(repTok)}&fileId=rep-1`,
      newData,
      { 'X-localdrop-Defer-Commit': '1' }
    );
    assert.equal(repUpload.status, 200);
    assert.equal(repUpload.json?.pendingCommit, true);
    const partOfProtected = getPartPath(protectedPath);
    assert.equal(fs.existsSync(partOfProtected), true, '.part must exist before commit');
    assert.deepEqual(await fs.promises.readFile(protectedPath), oldData, 'Old file must stay untouched before commit');

    const badCommit = await postJson(
      `http://127.0.0.1:${port}/commit?token=${encodeURIComponent(repTok)}&fileId=rep-1`,
      { sha256: wrongHash }
    );
    assert.equal(badCommit.status, 422, 'Mismatched SHA-256 commit must return 422');
    assert.deepEqual(await fs.promises.readFile(protectedPath), oldData, 'Old file must stay untouched after failed commit');
    assert.equal(fs.existsSync(partOfProtected), true, '.part must remain after failed commit');
    const incompleteEv = badReplaceEvents.find((e) => e.type === 'incomplete' && e.hasIncompletePart === true);
    assert.ok(incompleteEv, 'Server must emit incomplete event on failed commit');
    serverEventListener = null;
    console.log('PASS 9: Failed replace / bad SHA-256 leaves old file untouched & retains .part');

    // 10. Remove incomplete deletes ONLY .part + .part.json (never final or unrelated files)
    const removed = await server.removeIncomplete(incompleteEv.sessionId);
    assert.equal(removed.removedCount, 1);
    assert.equal(fs.existsSync(partOfProtected), false, '.part must be removed');
    assert.equal(fs.existsSync(getPartMetaPath(partOfProtected)), false, '.part.json must be removed');
    assert.deepEqual(await fs.promises.readFile(protectedPath), oldData, 'Existing final file must NOT be deleted');
    console.log('PASS 10: Remove incomplete deletes only .part and .part.json');

    // 11. Incomplete .part resume (matching name/size/mtimeMs resumes; changed mtimeMs restarts from 0)
    const resumePayload = crypto.randomBytes(96 * 1024);
    const resumeName = 'resumable.bin';
    const resumeFinal = path.join(downloadDir, resumeName);
    const resumePart = getPartPath(resumeFinal);
    const partialLen = 32 * 1024;
    const mtimeA = 1710000000000;

    incomingHandler = () => ({ accepted: true });
    const truncReq = await postJson(`http://127.0.0.1:${port}/request`, {
      id: 'sender-res-01',
      name: 'Sender',
      type: 'pc',
      files: [{ fileId: 'res-1', name: resumeName, size: resumePayload.length, mtimeMs: mtimeA }],
    });
    assert.equal(truncReq.status, 200);
    await postTruncated(
      `http://127.0.0.1:${port}/upload?token=${encodeURIComponent(String(truncReq.json.token))}&fileId=res-1`,
      resumePayload.subarray(0, partialLen),
      resumePayload.length,
      { 'X-localdrop-Defer-Commit': '1' }
    );
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(fs.existsSync(resumeFinal), false, 'Truncated transfer must not create final file');
    assert.equal(fs.existsSync(resumePart), true, 'Truncated transfer must keep .part file');
    assert.equal((await fs.promises.stat(resumePart)).size, partialLen);
    assert.equal(fs.existsSync(`${resumeFinal}${PART_SUFFIX}`), true);
    assert.equal(fs.existsSync(`${resumeFinal}${PART_SUFFIX}.json`) || fs.existsSync(`${resumePart}${PART_META_SUFFIX}`), true);

    const retryMatch = await postJson(`http://127.0.0.1:${port}/request`, {
      id: 'sender-res-01',
      name: 'Sender',
      type: 'pc',
      files: [{ fileId: 'res-1', name: resumeName, size: resumePayload.length, mtimeMs: mtimeA }],
    });
    const resumeOffsets = retryMatch.json.resumeOffsets as Record<string, number> | undefined;
    assert.equal(resumeOffsets?.['res-1'], partialLen, 'Matching name/size/mtimeMs must resume from .part size');

    const retryTok = String(retryMatch.json.token);
    const resumeUpload = await postRaw(
      `http://127.0.0.1:${port}/upload?token=${encodeURIComponent(retryTok)}&fileId=res-1`,
      resumePayload.subarray(partialLen),
      {
        'Content-Range': `bytes ${partialLen}-${resumePayload.length - 1}/${resumePayload.length}`,
        'X-localdrop-Defer-Commit': '1',
      }
    );
    assert.equal(resumeUpload.status, 200);
    const resumeCommit = await postJson(
      `http://127.0.0.1:${port}/commit?token=${encodeURIComponent(retryTok)}&fileId=res-1`,
      { sha256: sha256(resumePayload) }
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
    const retryChangedMtime = await postJson(`http://127.0.0.1:${port}/request`, {
      id: 'sender-res-02',
      name: 'Sender',
      type: 'pc',
      files: [{ fileId: 'res-2', name: restartName, size: resumePayload.length, mtimeMs: mtimeA + 5000 }],
    });
    const changedOffsets = retryChangedMtime.json.resumeOffsets as Record<string, number> | undefined;
    assert.equal(changedOffsets?.['res-2'], undefined, 'Changed mtimeMs must NOT resume .part');
    console.log('PASS 11: .part resume works on matching name/size/mtimeMs and restarts on mtime change');

    // 12. Minimal localdrop peer flow: exact { id, name, files:[{fileId,name,size}] }, token upload, 403 decline, 401 bad token, cancel
    incomingHandler = () => ({ accepted: false });
    const decl = await postJson(`http://127.0.0.1:${port}/request`, {
      id: 'mobile-min-01',
      name: 'Pixel',
      files: [{ fileId: 'file-dec-01', name: 'a.txt', size: 4 }],
    });
    assert.equal(decl.status, 403);

    incomingHandler = () => ({ accepted: true });
    const minReq = await postJson(`http://127.0.0.1:${port}/request`, {
      id: 'mobile-min-02',
      name: 'Phone',
      files: [{ fileId: 'file-min-01', name: 'hello.txt', size: 5 }],
    });
    assert.equal(minReq.status, 200);
    assert.equal(typeof minReq.json.token, 'string');
    const minTok = String(minReq.json.token);

    const badTok = await postRaw(
      `http://127.0.0.1:${port}/upload?token=wrong-token-0000000000000000&fileId=file-min-01`,
      Buffer.from('hello')
    );
    assert.equal(badTok.status, 401);

    const minUpload = await postRaw(
      `http://127.0.0.1:${port}/upload?token=${encodeURIComponent(minTok)}&fileId=file-min-01`,
      Buffer.from('hello')
    );
    assert.equal(minUpload.status, 200);
    assert.equal(await fs.promises.readFile(path.join(downloadDir, 'hello.txt'), 'utf8'), 'hello');

    const sessCancel = await postJson(`http://127.0.0.1:${port}/request`, {
      id: 'mobile-min-03',
      name: 'Phone',
      files: [{ fileId: 'file-can-01', name: 'cancel.txt', size: 100 }],
    });
    assert.equal(sessCancel.status, 200);
    const cancelRes = await postJson(
      `http://127.0.0.1:${port}/cancel?token=${encodeURIComponent(String(sessCancel.json.token))}`,
      {}
    );
    assert.equal(cancelRes.status, 200);
    console.log('PASS 12: Minimal localdrop flow (exact POST /request, POST /upload?token=&fileId=, 403/401/cancel) verified');

    // 13. Adaptive concurrency: mixed batch (small parallel, large strictly 1 at a time)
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
    console.log('PASS 13: Mixed batch concurrency verified (maxLargeInFlight=1)');

    client.close();
    await server.stop();

    // 14. UDP discovery (exact localdrop JSON, self-ignore, direct reply has reply:true, no reply loop, 6s-style REMOVAL, EADDRINUSE error)
    assert.equal(DISCOVERY_PORT, 45454);
    const testDiscPort = 46454;
    let peersA: PeerDevice[] = [];
    const discA = new LocalDropDiscovery({
      getIdentity: () => ({ id: 'disc-pc-a', name: 'PC A', type: 'desktop', port: 45455 }),
      onDevicesUpdated: (d) => {
        peersA = d;
      },
      discoveryPort: testDiscPort,
      announceIntervalMs: 5000,
      deviceTimeoutMs: 700,
      includeLoopbackForTests: true,
      getInterfaces: () => [
        { name: 'lo', address: '127.0.0.1', netmask: '255.0.0.0', broadcast: '127.255.255.255' },
      ],
    });
    await discA.start();

    const probe = dgram.createSocket('udp4');
    await new Promise<void>((resolve) => probe.bind(0, '127.0.0.1', () => resolve()));
    const receivedReplies: Array<Record<string, unknown>> = [];
    probe.on('message', (msg) => {
      receivedReplies.push(JSON.parse(msg.toString('utf8')) as Record<string, unknown>);
    });

    // Self-packet must be ignored and trigger zero replies
    const selfPacket = Buffer.from(
      JSON.stringify({ app: APP_ID, v: PROTOCOL_VERSION, id: 'disc-pc-a', name: 'PC A', type: 'pc', port: 45455 })
    );
    probe.send(selfPacket, 0, selfPacket.length, testDiscPort, '127.0.0.1');
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(peersA.some((p) => p.id === 'disc-pc-a'), false, 'Self-packet must be ignored');
    assert.equal(receivedReplies.length, 0, 'Self-packet must not receive a reply');

    // Mobile announcement must appear immediately AND trigger a single reply with "reply": true
    const mobileAnnounce = Buffer.from(
      JSON.stringify({ app: APP_ID, v: PROTOCOL_VERSION, id: 'disc-mobile-b', name: 'Phone B', type: 'mobile', port: 45455 })
    );
    probe.send(mobileAnnounce, 0, mobileAnnounce.length, testDiscPort, '127.0.0.1');
    await new Promise((r) => setTimeout(r, 150));
    const discoveredMobile = peersA.find((p) => p.id === 'disc-mobile-b');
    assert.ok(discoveredMobile, 'Mobile peer must appear immediately');
    assert.equal(discoveredMobile.ip, '127.0.0.1', 'Peer IP must come from UDP packet source');
    assert.equal(discoveredMobile.type, 'phone');
    assert.equal(receivedReplies.length, 1, 'Discovery packet must trigger exactly 1 direct reply');
    assert.deepEqual(receivedReplies[0], {
      app: APP_ID,
      v: PROTOCOL_VERSION,
      id: 'disc-pc-a',
      name: 'PC A',
      type: 'pc',
      port: 45455,
      reply: true,
    });

    // Reply packet ("reply": true) must NEVER be answered (no ping-pong loop)
    const mobileReply = Buffer.from(
      JSON.stringify({
        app: APP_ID,
        v: PROTOCOL_VERSION,
        id: 'disc-mobile-b',
        name: 'Phone B',
        type: 'mobile',
        port: 45455,
        reply: true,
      })
    );
    probe.send(mobileReply, 0, mobileReply.length, testDiscPort, '127.0.0.1');
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(receivedReplies.length, 1, 'Reply packet must NEVER be answered');

    // Silent peer must be REMOVED (not just marked offline) after timeout
    await new Promise((r) => setTimeout(r, 1000));
    assert.equal(
      peersA.some((p) => p.id === 'disc-mobile-b'),
      false,
      'Silent peer must be removed after timeout'
    );

    await new Promise<void>((resolve) => probe.close(() => resolve()));
    await discA.stop();

    // EADDRINUSE must report a clear discovery error
    const errPort = 46455;
    const blocker = dgram.createSocket({ type: 'udp4', reuseAddr: false });
    await new Promise<void>((resolve) => blocker.bind(errPort, '0.0.0.0', () => resolve()));
    let capturedErr: string | undefined;
    const discFail = new LocalDropDiscovery({
      getIdentity: () => ({ id: 'disc-err', name: 'Err PC', type: 'desktop', port: 45455 }),
      onDevicesUpdated: () => {},
      onStatusChange: (s) => {
        if (s.error) capturedErr = s.error;
      },
      discoveryPort: errPort,
      includeLoopbackForTests: true,
    });
    await assert.rejects(() => discFail.start(), /already in use/i);
    assert.ok(capturedErr && /46455/.test(capturedErr), 'DiscoveryStatus must include clear EADDRINUSE error');
    await new Promise<void>((resolve) => blocker.close(() => resolve()));

    console.log('PASS 14: UDP discovery (exact JSON, self-ignore, reply:true no-loop, silent removal, EADDRINUSE error) verified');

    // 15. Save location (create/reuse Downloads/LocalDrop, fallback on unavailable) & Device name (non-empty, max 32)
    const prefsUserData = path.join(tmpRoot, 'prefs-userdata');
    const defaultLocalDropDir = path.join(tmpRoot, 'Downloads', 'LocalDrop');
    const customDir = path.join(tmpRoot, 'CustomDest');
    await fs.promises.mkdir(prefsUserData, { recursive: true });
    await fs.promises.mkdir(customDir, { recursive: true });

    // First launch creates Downloads/LocalDrop automatically
    const firstStore = new MainStateStore(prefsUserData, defaultLocalDropDir);
    assert.equal(fs.existsSync(defaultLocalDropDir), true, 'First launch must create Downloads/LocalDrop');
    assert.equal(firstStore.getSettings().downloadDir, defaultLocalDropDir);
    assert.ok(firstStore.getSettings().deviceName.length >= 1 && firstStore.getSettings().deviceName.length <= DEVICE_NAME_MAX_LENGTH);

    // Existing file in LocalDrop must survive reuse on relaunch
    const sentinel = path.join(defaultLocalDropDir, 'keep-me.txt');
    await fs.promises.writeFile(sentinel, 'KEEP');
    const relaunchStore = new MainStateStore(prefsUserData, defaultLocalDropDir);
    assert.equal(await fs.promises.readFile(sentinel, 'utf8'), 'KEEP');

    // Changing Save location persists across restart and does not move old files
    const oldFileInCustom = path.join(customDir, 'existing-custom.txt');
    await fs.promises.writeFile(oldFileInCustom, 'STAY');
    await relaunchStore.updateSettings({
      ...relaunchStore.getSettings(),
      deviceName: 'Studio Desktop',
      downloadDir: customDir,
    });
    const afterRestart = new MainStateStore(prefsUserData, defaultLocalDropDir);
    assert.equal(afterRestart.getSettings().downloadDir, customDir);
    assert.equal(afterRestart.getSettings().deviceName, 'Studio Desktop');
    assert.equal(fs.existsSync(sentinel), true, 'Changing save location must not move old files');

    // Removing the chosen folder triggers fallback to Downloads/LocalDrop with a notice
    await fs.promises.rm(customDir, { recursive: true, force: true });
    const fallbackStore = new MainStateStore(prefsUserData, defaultLocalDropDir);
    assert.equal(fallbackStore.getSettings().downloadDir, defaultLocalDropDir);
    assert.ok(fallbackStore.getDownloadDirNotice()?.includes('unavailable'));

    // Device name validation: non-empty & <= 32 chars
    assert.equal(
      SettingsSchema.safeParse({ ...fallbackStore.getSettings(), deviceName: '   ' }).success,
      false,
      'Empty device name must be rejected'
    );
    assert.equal(
      SettingsSchema.safeParse({ ...fallbackStore.getSettings(), deviceName: 'A'.repeat(33) }).success,
      false,
      'Device name over 32 chars must be rejected'
    );
    assert.equal(
      SettingsSchema.safeParse({ ...fallbackStore.getSettings(), deviceName: 'A'.repeat(32) }).success,
      true,
      '32-char device name must be accepted'
    );
    console.log('PASS 15: Default Downloads/LocalDrop creation/reuse, fallback notice, and 32-char device name validation verified');

    // 16. LAN media streaming: both directions (PC -> Mobile & Mobile -> PC),
    // HTTP Range seeking (206/416), HEAD, MIME/Content-Length, key/path security,
    // Accept (200), Decline (403), Expiry (408), Stop (/stream-stop), and temp .m3u
    const mediaDir = path.join(tmpRoot, 'media');
    const pcDlDir = path.join(tmpRoot, 'pc-stream-dl');
    const mobileDlDir = path.join(tmpRoot, 'mobile-stream-dl');
    await fs.promises.mkdir(mediaDir, { recursive: true });
    await fs.promises.mkdir(pcDlDir, { recursive: true });
    await fs.promises.mkdir(mobileDlDir, { recursive: true });

    const sampleVideoBytes = crypto.randomBytes(64 * 1024 + 321); // >64KB non-aligned
    const sampleAudioBytes = crypto.randomBytes(32 * 1024 + 77);
    const sampleVideoPath = path.join(mediaDir, 'vacation clip.mp4');
    const sampleAudioPath = path.join(mediaDir, 'podcast.mp3');
    await fs.promises.writeFile(sampleVideoPath, sampleVideoBytes);
    await fs.promises.writeFile(sampleAudioPath, sampleAudioBytes);

    let mobileStreamDecision: 'accept' | 'decline' | 'expire' = 'accept';
    let pcStreamDecision: 'accept' | 'decline' | 'expire' = 'accept';
    const mobileStreamEvents: StreamEvent[] = [];
    const pcStreamEvents: StreamEvent[] = [];
    const pcAcceptedStreams: IncomingStreamRequest[] = [];
    const mobileAcceptedStreams: IncomingStreamRequest[] = [];

    const streamPcServer = new LocalDropServer({
      getIdentity: () => ({ id: 'stream-pc-1', name: 'PC Streamer', type: 'desktop', os: 'Windows', port: 47551 }),
      getSettings: () => ({
        deviceName: 'PC Streamer',
        deviceType: 'desktop',
        downloadDir: pcDlDir,
        port: 47551,
        maxConcurrentFiles: 4,
        preserveFolders: true,
        verifySha256: true,
        autoReceive: 'off',
      }),
      onIncomingRequest: () => {},
      onTransferEvent: () => {},
      onIncomingStreamRequest: (req) => {
        if (pcStreamDecision === 'accept') {
          setTimeout(() => streamPcServer.resolveIncomingStreamDecision(req.streamId, true), 15);
        } else if (pcStreamDecision === 'decline') {
          setTimeout(() => streamPcServer.resolveIncomingStreamDecision(req.streamId, false), 15);
        }
      },
      onStreamAccepted: (req) => pcAcceptedStreams.push(req),
      onStreamEvent: (ev) => pcStreamEvents.push(ev),
      streamRequestTimeoutMs: 250,
    });

    const streamMobileServer = new LocalDropServer({
      getIdentity: () => ({ id: 'stream-mob-1', name: 'Phone Streamer', type: 'phone', os: 'Android', port: 47552 }),
      getSettings: () => ({
        deviceName: 'Phone Streamer',
        deviceType: 'phone',
        downloadDir: mobileDlDir,
        port: 47552,
        maxConcurrentFiles: 4,
        preserveFolders: true,
        verifySha256: true,
        autoReceive: 'off',
      }),
      onIncomingRequest: () => {},
      onTransferEvent: () => {},
      onIncomingStreamRequest: (req) => {
        if (mobileStreamDecision === 'accept') {
          setTimeout(() => streamMobileServer.resolveIncomingStreamDecision(req.streamId, true), 15);
        } else if (mobileStreamDecision === 'decline') {
          setTimeout(() => streamMobileServer.resolveIncomingStreamDecision(req.streamId, false), 15);
        }
      },
      onStreamAccepted: (req) => mobileAcceptedStreams.push(req),
      onStreamEvent: (ev) => mobileStreamEvents.push(ev),
      streamRequestTimeoutMs: 250,
    });

    const httpFetch = (
      url: string,
      options: { method?: string; headers?: Record<string, string> } = {}
    ): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> =>
      new Promise((resolve, reject) => {
        const parsed = new URL(url);
        const req = http.request(
          {
            hostname: parsed.hostname,
            port: parsed.port,
            path: `${parsed.pathname}${parsed.search}`,
            method: options.method ?? 'GET',
            headers: options.headers,
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (c: Buffer) => chunks.push(c));
            res.on('end', () =>
              resolve({
                status: res.statusCode ?? 0,
                headers: res.headers,
                body: Buffer.concat(chunks),
              })
            );
          }
        );
        req.on('error', reject);
        req.end();
      });

    await streamPcServer.start(47551);
    await streamMobileServer.start(47552);
    const streamClient = new LocalDropClient();

    try {
      // --- Direction 1: PC -> Mobile (video/mp4) ---
      const pcHosted = await streamPcServer.registerHostedStream({
        filePath: sampleVideoPath,
        hostForUrl: '127.0.0.1',
        peerId: 'stream-mob-1',
        peerName: 'Phone Streamer',
        peerType: 'phone',
        peerIp: '127.0.0.1',
        peerPort: 47552,
      });

      const reqPcToMob = await streamClient.sendStreamRequest({
        ip: '127.0.0.1',
        port: 47552,
        payload: {
          id: 'stream-pc-1',
          name: 'PC Streamer',
          streamId: pcHosted.session.streamId,
          fileName: pcHosted.session.fileName,
          size: pcHosted.session.size,
          mime: pcHosted.session.mime,
          url: pcHosted.session.url,
        },
        timeoutMs: 3000,
      });
      assert.equal(reqPcToMob.accepted, true, 'PC -> Mobile stream request should be accepted');
      assert.equal(reqPcToMob.statusCode, 200);
      assert.equal(mobileAcceptedStreams.length, 1);

      // HEAD probe
      const headRes = await httpFetch(pcHosted.session.url, { method: 'HEAD' });
      assert.equal(headRes.status, 200);
      assert.equal(headRes.headers['content-type'], 'video/mp4');
      assert.equal(headRes.headers['accept-ranges'], 'bytes');
      assert.equal(Number(headRes.headers['content-length']), sampleVideoBytes.length);
      assert.equal(headRes.body.length, 0);

      // Full GET (200)
      const fullRes = await httpFetch(pcHosted.session.url);
      assert.equal(fullRes.status, 200);
      assert.equal(fullRes.headers['content-type'], 'video/mp4');
      assert.equal(Number(fullRes.headers['content-length']), sampleVideoBytes.length);
      assert.equal(fullRes.body.equals(sampleVideoBytes), true);

      // Range seek: start slice (0-1023)
      const r1 = await httpFetch(pcHosted.session.url, { headers: { Range: 'bytes=0-1023' } });
      assert.equal(r1.status, 206);
      assert.equal(r1.headers['content-range'], `bytes 0-1023/${sampleVideoBytes.length}`);
      assert.equal(Number(r1.headers['content-length']), 1024);
      assert.equal(r1.body.equals(sampleVideoBytes.subarray(0, 1024)), true);

      // Range seek: middle slice (16384-24575)
      const r2 = await httpFetch(pcHosted.session.url, { headers: { Range: 'bytes=16384-24575' } });
      assert.equal(r2.status, 206);
      assert.equal(r2.headers['content-range'], `bytes 16384-24575/${sampleVideoBytes.length}`);
      assert.equal(Number(r2.headers['content-length']), 8192);
      assert.equal(r2.body.equals(sampleVideoBytes.subarray(16384, 24576)), true);

      // Range seek: open-ended (60000-)
      const r3 = await httpFetch(pcHosted.session.url, { headers: { Range: 'bytes=60000-' } });
      assert.equal(r3.status, 206);
      assert.equal(
        r3.headers['content-range'],
        `bytes 60000-${sampleVideoBytes.length - 1}/${sampleVideoBytes.length}`
      );
      assert.equal(r3.body.equals(sampleVideoBytes.subarray(60000)), true);

      // Range seek: suffix (-512)
      const r4 = await httpFetch(pcHosted.session.url, { headers: { Range: 'bytes=-512' } });
      assert.equal(r4.status, 206);
      assert.equal(
        r4.headers['content-range'],
        `bytes ${sampleVideoBytes.length - 512}-${sampleVideoBytes.length - 1}/${sampleVideoBytes.length}`
      );
      assert.equal(r4.body.equals(sampleVideoBytes.subarray(sampleVideoBytes.length - 512)), true);

      // Invalid out-of-range -> 416
      const rBad = await httpFetch(pcHosted.session.url, {
        headers: { Range: `bytes=${sampleVideoBytes.length + 50}-` },
      });
      assert.equal(rBad.status, 416);

      // Security: missing key, wrong key, wrong filename, traversal
      const baseNoKey = pcHosted.session.url.split('?')[0];
      assert.equal((await httpFetch(baseNoKey)).status, 403, 'Missing key must return 403');
      assert.equal((await httpFetch(`${baseNoKey}?key=wrong_key_1234567890`)).status, 403, 'Wrong key must return 403');
      assert.equal(
        (await httpFetch(`http://127.0.0.1:47551/stream/${pcHosted.session.streamId}/other.mp4?key=${encodeURIComponent(pcHosted.key)}`)).status,
        404,
        'Different filename must return 404'
      );
      assert.equal(
        (await httpFetch(`http://127.0.0.1:47551/stream/${pcHosted.session.streamId}/..%2Fsecret.txt?key=${encodeURIComponent(pcHosted.key)}`)).status,
        404,
        'Traversal filename must return 404'
      );

      // Invalid URL on POST /stream-request -> 400
      const badUrlRes = await streamClient.sendStreamRequest({
        ip: '127.0.0.1',
        port: 47552,
        payload: {
          id: 'stream-pc-1',
          name: 'PC Streamer',
          streamId: 'st-badurl01',
          fileName: 'evil.mp4',
          size: 100,
          mime: 'video/mp4',
          url: 'file:///etc/passwd',
        },
        timeoutMs: 2000,
      });
      assert.equal(badUrlRes.statusCode, 400);

      // Sender Stop disables URL and notifies receiver
      streamPcServer.stopHostedStream(pcHosted.session.streamId);
      await streamClient.sendStreamStop('127.0.0.1', 47552, pcHosted.session.streamId);
      assert.equal((await httpFetch(pcHosted.session.url)).status, 404, 'Stopped stream URL must return 404');
      assert.ok(
        mobileStreamEvents.some((e) => e.type === 'incoming-stopped' && e.streamId === pcHosted.session.streamId),
        'Receiver must be notified on POST /stream-stop'
      );

      // --- Direction 2: Mobile -> PC (audio/mpeg + temp .m3u) ---
      const mobHosted = await streamMobileServer.registerHostedStream({
        filePath: sampleAudioPath,
        hostForUrl: '127.0.0.1',
        peerId: 'stream-pc-1',
        peerName: 'PC Streamer',
        peerType: 'desktop',
        peerIp: '127.0.0.1',
        peerPort: 47551,
      });
      const reqMobToPc = await streamClient.sendStreamRequest({
        ip: '127.0.0.1',
        port: 47551,
        payload: {
          id: 'stream-mob-1',
          name: 'Phone Streamer',
          streamId: mobHosted.session.streamId,
          fileName: mobHosted.session.fileName,
          size: mobHosted.session.size,
          mime: mobHosted.session.mime,
          url: mobHosted.session.url,
        },
        timeoutMs: 3000,
      });
      assert.equal(reqMobToPc.accepted, true, 'Mobile -> PC stream request should be accepted');
      assert.equal(pcAcceptedStreams.length, 1);

      // Verify PC temp .m3u playlist points cleanly at the mobile stream URL
      const m3uPath = await createTempM3uPlaylist(
        mobHosted.session.url,
        mobHosted.session.fileName,
        mobHosted.session.streamId,
        tmpRoot
      );
      const m3uText = await fs.promises.readFile(m3uPath, 'utf8');
      assert.ok(m3uText.startsWith('#EXTM3U\n'));
      assert.ok(m3uText.includes('podcast.mp3'));
      assert.ok(m3uText.includes(mobHosted.session.url));
      await cleanupStreamPlaylist(mobHosted.session.streamId);
      assert.equal(fs.existsSync(m3uPath), false, 'Temp .m3u must be removed on cleanup');

      // Seek audio stream from mobile server (middle byte range)
      const audioSeek = await httpFetch(mobHosted.session.url, { headers: { Range: 'bytes=4096-8191' } });
      assert.equal(audioSeek.status, 206);
      assert.equal(audioSeek.headers['content-type'], 'audio/mpeg');
      assert.equal(audioSeek.body.equals(sampleAudioBytes.subarray(4096, 8192)), true);

      // Receiver stops mobile stream -> mobile stops hosting & URL returns 404
      await streamClient.sendStreamStop('127.0.0.1', 47552, mobHosted.session.streamId);
      assert.ok(
        mobileStreamEvents.some((e) => e.type === 'outgoing-stopped' && e.streamId === mobHosted.session.streamId),
        'Sender must be notified when receiver sends POST /stream-stop'
      );
      assert.equal((await httpFetch(mobHosted.session.url)).status, 404);

      // Decline returns 403
      mobileStreamDecision = 'decline';
      const declHosted = await streamPcServer.registerHostedStream({
        filePath: sampleVideoPath,
        hostForUrl: '127.0.0.1',
        peerId: 'stream-mob-1',
        peerName: 'Phone Streamer',
        peerType: 'phone',
        peerIp: '127.0.0.1',
        peerPort: 47552,
      });
      const declRes = await streamClient.sendStreamRequest({
        ip: '127.0.0.1',
        port: 47552,
        payload: {
          id: 'stream-pc-1',
          name: 'PC Streamer',
          streamId: declHosted.session.streamId,
          fileName: declHosted.session.fileName,
          size: declHosted.session.size,
          mime: declHosted.session.mime,
          url: declHosted.session.url,
        },
        timeoutMs: 3000,
      });
      assert.equal(declRes.accepted, false);
      assert.equal(declRes.statusCode, 403, 'Declined stream must return 403');
      streamPcServer.stopHostedStream(declHosted.session.streamId);

      // Expiry returns 408
      mobileStreamDecision = 'expire';
      const expHosted = await streamPcServer.registerHostedStream({
        filePath: sampleVideoPath,
        hostForUrl: '127.0.0.1',
        peerId: 'stream-mob-1',
        peerName: 'Phone Streamer',
        peerType: 'phone',
        peerIp: '127.0.0.1',
        peerPort: 47552,
      });
      const expRes = await streamClient.sendStreamRequest({
        ip: '127.0.0.1',
        port: 47552,
        payload: {
          id: 'stream-pc-1',
          name: 'PC Streamer',
          streamId: expHosted.session.streamId,
          fileName: expHosted.session.fileName,
          size: expHosted.session.size,
          mime: expHosted.session.mime,
          url: expHosted.session.url,
        },
        timeoutMs: 3000,
      });
      assert.equal(expRes.accepted, false);
      assert.equal(expRes.statusCode, 408, 'Expired stream request must return 408');
      streamPcServer.stopHostedStream(expHosted.session.streamId);
    } finally {
      streamClient.close();
      await Promise.all([streamPcServer.stop(), streamMobileServer.stop()]);
    }

    console.log('PASS 16: Bidirectional LAN streaming (PC↔Mobile), Range seeking (206/416), security, decline (403), expiry (408), .m3u playlist, and /stream-stop verified');

    // 17. Pause & auto-resume on dropped connections:
    //  - .part kept on drop, UI/events show "Waiting for connection"
    //  - Completed files in batch aren't resent
    //  - Rediscovery with changed IP matches by device id, calls GET /upload-status,
    //    resumes with POST /upload?token=&fileId=&offset=<received>, verifies size before rename
    //  - .part deleted on cancel AND on disconnect token expiry (401 afterwards)
    const resumeDir = path.join(tmpRoot, 'pause-resume-src');
    const pauseDlDir = path.join(tmpRoot, 'pause-resume-dl');
    await fs.promises.mkdir(resumeDir, { recursive: true });
    await fs.promises.mkdir(pauseDlDir, { recursive: true });

    const completedPayload = crypto.randomBytes(48 * 1024);
    const largeDropPayload = crypto.randomBytes(384 * 1024);
    const fileAPath = path.join(resumeDir, 'already-done.bin');
    const fileBPath = path.join(resumeDir, 'resumable-drop.bin');
    await fs.promises.writeFile(fileAPath, completedPayload);
    await fs.promises.writeFile(fileBPath, largeDropPayload);

    const serverEvents17: TransferProgressEvent[] = [];
    const requestedPaths17: string[] = [];
    const pauseServer = new LocalDropServer({
      getIdentity: () => ({ id: 'peer-pause-id', name: 'Pause Phone', type: 'phone', os: 'Android', port: 47561 }),
      getSettings: () => ({
        deviceName: 'Pause Phone',
        deviceType: 'phone',
        downloadDir: pauseDlDir,
        port: 47561,
        maxConcurrentFiles: 1,
        preserveFolders: true,
        verifySha256: true,
        autoReceive: 'off',
      }),
      onIncomingRequest: (req) => pauseServer.resolveIncomingDecision(req.id, true),
      onTransferEvent: (ev) => serverEvents17.push(ev),
      disconnectTokenTtlMs: 5_000,
    });

    const srvAny17 = pauseServer as unknown as {
      handleRequest: (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void>;
    };
    const origHandleReq17 = srvAny17.handleRequest.bind(pauseServer);
    srvAny17.handleRequest = async (req: http.IncomingMessage, res: http.ServerResponse) => {
      if (req.url) {
        const parsed = new URL(req.url, 'http://localhost');
        const off = parsed.searchParams.get('offset');
        requestedPaths17.push(`${req.method} ${parsed.pathname}${off !== null ? `?offset=${off}` : ''}`);
      }
      await origHandleReq17(req, res);
    };

    await pauseServer.start(47561);

    // TCP drop proxy on port 47560 -> forwards to 47561 and cuts connection mid-fileB (~100 KB into fileB)
    let totalUpBytesThroughProxy = 0;
    let proxyDropped = false;
    const dropThresholdBytes = completedPayload.length + 110 * 1024;
    const proxySockets = new Set<net.Socket>();
    const tcpDropProxy = net.createServer((clientSock) => {
      proxySockets.add(clientSock);
      const upstreamSock = net.connect(47561, '127.0.0.1');
      proxySockets.add(upstreamSock);

      clientSock.on('data', (chunk: Buffer) => {
        if (proxyDropped) return;
        totalUpBytesThroughProxy += chunk.length;
        if (totalUpBytesThroughProxy >= dropThresholdBytes) {
          proxyDropped = true;
          const partialChunk = chunk.subarray(0, Math.min(chunk.length, 4096));
          if (partialChunk.length > 0) upstreamSock.write(partialChunk);
          setTimeout(() => {
            clientSock.destroy();
            upstreamSock.destroy();
          }, 15);
          return;
        }
        upstreamSock.write(chunk);
      });
      upstreamSock.on('data', (chunk: Buffer) => {
        if (!clientSock.destroyed) clientSock.write(chunk);
      });
      const cleanup = () => {
        proxySockets.delete(clientSock);
        proxySockets.delete(upstreamSock);
        if (!clientSock.destroyed) clientSock.destroy();
        if (!upstreamSock.destroyed) upstreamSock.destroy();
      };
      clientSock.on('error', cleanup);
      upstreamSock.on('error', cleanup);
      clientSock.on('close', cleanup);
      upstreamSock.on('close', cleanup);
    });
    await new Promise<void>((resolve) => tcpDropProxy.listen(47560, '127.0.0.1', resolve));

    const pauseClient = new LocalDropClient({ disconnectTokenTtlMs: 5_000 });
    const clientEvents17: TransferProgressEvent[] = [];

    try {
      const donePromise = new Promise<TransferProgressEvent>((resolve, reject) => {
        const startSend = async () => {
          await pauseClient.sendFiles({
            input: {
              ip: '127.0.0.1',
              port: 47560,
              peerId: 'peer-pause-id',
              peerName: 'Pause Phone',
              peerType: 'phone',
              filePaths: [fileAPath, fileBPath],
            },
            localDevice: {
              id: 'pc-sender-17',
              name: 'PC Sender 17',
              type: 'desktop',
              os: 'Windows',
              ip: '127.0.0.1',
              ips: ['127.0.0.1'],
              port: 45455,
              subnet: '127.0.0',
              online: true,
            },
            maxConcurrentFiles: 1,
            verifySha256: true,
            autoReceive: 'off',
            onEvent: (ev) => {
              clientEvents17.push(ev);
              if (ev.type === 'paused') {
                // Close drop proxy and wait briefly for server writeStream flush, then verify .part and rediscover on new IP/port
                tcpDropProxy.close();
                setTimeout(() => {
                  const partPath = getPartPath(path.join(pauseDlDir, 'resumable-drop.bin'));
                  if (!fs.existsSync(partPath)) {
                    reject(new Error('.part file must be kept on dropped connection'));
                    return;
                  }
                  const partSize = fs.statSync(partPath).size;
                  if (partSize <= 0 || partSize >= largeDropPayload.length) {
                    reject(new Error(`Expected partial .part size between 1 and ${largeDropPayload.length - 1}, got ${partSize}`));
                    return;
                  }

                  const uploadCountBeforeResume = requestedPaths17.filter((p) => p.startsWith('POST /upload')).length;
                  if (uploadCountBeforeResume !== 2) {
                    reject(new Error(`Expected 2 uploads before resume (fileA + dropped fileB), got ${uploadCountBeforeResume}`));
                    return;
                  }

                  // Simulate rediscovery matching by peer device id with changed IP & port
                  const nextIp = process.platform === 'darwin' ? '127.0.0.1' : '127.0.0.2';
                  pauseClient.handlePeerSeen({
                    id: 'peer-pause-id',
                    name: 'Pause Phone',
                    type: 'phone',
                    os: 'Android',
                    ip: nextIp,
                    port: 47561,
                    online: true,
                    lastSeenMs: 0,
                    source: 'lan',
                    version: 1,
                  });
                }, 100);
              } else if (ev.type === 'completed') {
                resolve(ev);
              } else if (ev.type === 'failed' || ev.type === 'cancelled') {
                reject(new Error(`Unexpected terminal event: ${ev.type} ${ev.errorMessage ?? ''}`));
              }
            },
          });
        };
        void startSend().catch(reject);
      });

      const finalEv = await donePromise;
      assert.equal(finalEv.type, 'completed');

      // Check paused event statusNote and errorMessage on both client & server
      const senderPaused = clientEvents17.find((e) => e.type === 'paused');
      const receiverPaused = serverEvents17.find((e) => e.type === 'paused');
      assert.ok(senderPaused, 'Sender must emit paused event');
      assert.equal(senderPaused.statusNote, 'Waiting for connection');
      assert.ok(receiverPaused, 'Receiver must emit paused event');
      assert.equal(receiverPaused.statusNote, 'Waiting for connection');

      // Verify GET /upload-status & POST /upload?offset= were called, and already-done.bin was NOT resent
      const statusCalls = requestedPaths17.filter((p) => p.startsWith('GET /upload-status'));
      const offsetCalls = requestedPaths17.filter((p) => p.startsWith('POST /upload?offset='));
      const uploadCalls = requestedPaths17.filter((p) => p.startsWith('POST /upload'));
      assert.equal(statusCalls.length, 1, 'GET /upload-status should only query uncompleted fileB');
      assert.equal(offsetCalls.length, 1, 'POST /upload?offset= should resume fileB');
      assert.equal(uploadCalls.length, 3, 'Total uploads: fileA (1) + fileB drop (1) + fileB resume (1), fileA NOT resent');

      // Verify final files exist, match exact bytes & SHA-256, and .part was removed after size verification + rename
      assert.equal(sha256(await fs.promises.readFile(path.join(pauseDlDir, 'already-done.bin'))), sha256(completedPayload));
      assert.equal(sha256(await fs.promises.readFile(path.join(pauseDlDir, 'resumable-drop.bin'))), sha256(largeDropPayload));
      assert.equal(fs.existsSync(getPartPath(path.join(pauseDlDir, 'resumable-drop.bin'))), false);
    } finally {
      for (const s of proxySockets) s.destroy();
      tcpDropProxy.close();
      pauseClient.close();
      await pauseServer.stop();
    }

    // Subtest 17b: Cancel while paused deletes .part & .part.json; Expiry after TTL deletes .part & returns 401
    const cancelExpDlDir = path.join(tmpRoot, 'pause-cancel-exp-dl');
    await fs.promises.mkdir(cancelExpDlDir, { recursive: true });
    const expServer = new LocalDropServer({
      getIdentity: () => ({ id: 'peer-exp-id', name: 'Exp Phone', type: 'phone', os: 'Android', port: 47562 }),
      getSettings: () => ({
        deviceName: 'Exp Phone',
        deviceType: 'phone',
        downloadDir: cancelExpDlDir,
        port: 47562,
        maxConcurrentFiles: 1,
        preserveFolders: true,
        verifySha256: true,
        autoReceive: 'off',
      }),
      onIncomingRequest: (req) => expServer.resolveIncomingDecision(req.id, true),
      onTransferEvent: () => {},
      disconnectTokenTtlMs: 180,
    });
    await expServer.start(47562);

    try {
      const partCancelTarget = path.join(cancelExpDlDir, 'cancel-me.bin');
      const partCancelFile = getPartPath(partCancelTarget);
      const cancelReq = await postJson('http://127.0.0.1:47562/request', {
        id: 'sender-can-17',
        name: 'Sender',
        type: 'pc',
        files: [{ fileId: 'f-can', name: 'cancel-me.bin', size: 65536 }],
      });
      assert.equal(cancelReq.status, 200);
      const cancelTok = String(cancelReq.json.token);
      await postTruncated(
        `http://127.0.0.1:47562/upload?token=${encodeURIComponent(cancelTok)}&fileId=f-can`,
        crypto.randomBytes(16384),
        65536
      );
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(fs.existsSync(partCancelFile), true, '.part kept while paused');

      // GET /upload-status reports received bytes
      const stBeforeCancel = await getJson(`http://127.0.0.1:47562/upload-status?token=${encodeURIComponent(cancelTok)}&fileId=f-can`);
      assert.equal(stBeforeCancel.status, 200);
      assert.equal((stBeforeCancel.json as { received: number }).received, 16384);

      // Cancel deletes .part + .part.json and invalidates token
      const doCancel = await postJson(`http://127.0.0.1:47562/cancel?token=${encodeURIComponent(cancelTok)}`, {});
      assert.equal(doCancel.status, 200);
      assert.equal(fs.existsSync(partCancelFile), false, 'Cancel must delete .part');
      assert.equal(fs.existsSync(getPartMetaPath(partCancelFile)), false, 'Cancel must delete .part.json');

      // Expiry deletes .part + .part.json and rejects subsequent /upload-status with 401
      const expTarget = path.join(cancelExpDlDir, 'expire-me.bin');
      const expPart = getPartPath(expTarget);
      const expReq = await postJson('http://127.0.0.1:47562/request', {
        id: 'sender-exp-17',
        name: 'Sender',
        type: 'pc',
        files: [{ fileId: 'f-exp', name: 'expire-me.bin', size: 65536 }],
      });
      assert.equal(expReq.status, 200);
      const expTok = String(expReq.json.token);
      await postTruncated(
        `http://127.0.0.1:47562/upload?token=${encodeURIComponent(expTok)}&fileId=f-exp`,
        crypto.randomBytes(8192),
        65536
      );
      await new Promise((r) => setTimeout(r, 320));
      assert.equal(fs.existsSync(expPart), false, 'Expired paused transfer must delete .part');
      assert.equal(fs.existsSync(getPartMetaPath(expPart)), false, 'Expired paused transfer must delete .part.json');

      const stAfterExp = await postJson(`http://127.0.0.1:47562/cancel?token=${encodeURIComponent(expTok)}`, {});
      assert.equal(stAfterExp.status, 401, 'Expired token must be invalidated');
      const statusAfterExp = await new Promise<number>((resolve, reject) => {
        http.get(`http://127.0.0.1:47562/upload-status?token=${encodeURIComponent(expTok)}&fileId=f-exp`, (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        }).on('error', reject);
      });
      assert.equal(statusAfterExp, 401, 'GET /upload-status must return 401 after token expiry');
    } finally {
      await expServer.stop();
    }

    console.log('PASS 17: Pause ("Waiting for connection"), .part retention, IP-changed rediscovery auto-resume via /upload-status + /upload?offset=, completed-file skip, cancel & expiry cleanup verified');

    // ------------------------------------------------------------------
    // PASS 18: Text sharing via existing /request & /upload (kind:"text")
    // ------------------------------------------------------------------
    const textDlDir = path.join(tmpRoot, 'text-downloads');
    await fs.promises.mkdir(textDlDir, { recursive: true });
    const receivedTexts: TextMessage[] = [];
    const textTransferEvents: TransferProgressEvent[] = [];
    const textIncomingReqs: IncomingRequest[] = [];
    let acceptText = true;

    const textServer = new LocalDropServer({
      getIdentity: () => ({ id: 'peer-text-rx', name: 'Text Receiver', type: 'phone', os: 'Android', port: 47563 }),
      getSettings: () => ({
        deviceName: 'Text Receiver',
        deviceType: 'phone',
        downloadDir: textDlDir,
        port: 47563,
        maxConcurrentFiles: 2,
        preserveFolders: true,
        verifySha256: true,
        autoReceive: 'off',
      }),
      onIncomingRequest: (req) => {
        textIncomingReqs.push(req);
        textServer.resolveIncomingDecision(req.id, acceptText);
      },
      onTransferEvent: (ev) => textTransferEvents.push(ev),
      onTextMessage: (msg) => receivedTexts.push(msg),
    });
    await textServer.start(47563);

    const textClient = new LocalDropClient();
    const senderLocalDevice = {
      id: 'peer-text-tx',
      name: 'Text Sender',
      type: 'desktop' as const,
      os: 'Windows',
      ip: '127.0.0.1',
      ips: ['127.0.0.1'],
      port: 47564,
      subnet: '127.0.0.0/24',
      online: true,
    };

    try {
      // 1) Normal text send with Unicode and HTML-like content stays plain text with zero disk writes
      const sampleText = 'Hello 🌍!\nLine 2: <script>alert(1)</script> & "quotes"';
      const sentTexts: TextMessage[] = [];
      const sendResult = await textClient.sendText({
        input: {
          ip: '127.0.0.1',
          port: 47563,
          peerId: 'peer-text-rx',
          peerName: 'Text Receiver',
          peerType: 'phone',
          text: sampleText,
        },
        localDevice: senderLocalDevice,
        onTextMessage: (msg) => sentTexts.push(msg),
      });

      assert.ok(sendResult.sessionId.startsWith('send-txt-'));
      assert.equal(sentTexts.length, 1);
      assert.equal(sentTexts[0].direction, 'sending');
      assert.equal(sentTexts[0].text, sampleText);
      assert.equal(textIncomingReqs.length, 1);
      assert.equal(textIncomingReqs[0].files[0].name, 'message.txt');
      assert.equal(textIncomingReqs[0].files[0].kind, 'text');
      assert.equal(receivedTexts.length, 1);
      assert.equal(receivedTexts[0].direction, 'received');
      assert.equal(receivedTexts[0].text, sampleText);
      assert.equal(receivedTexts[0].size, Buffer.byteLength(sampleText, 'utf8'));
      assert.equal(textTransferEvents.length, 0, 'Text-only sessions must not emit file transfer events');
      assert.deepEqual(
        await fs.promises.readdir(textDlDir),
        [],
        'Text items must NEVER be saved to Downloads'
      );

      // 2) Declined text request returns 403 error and delivers nothing
      acceptText = false;
      await assert.rejects(
        () =>
          textClient.sendText({
            input: {
              ip: '127.0.0.1',
              port: 47563,
              peerId: 'peer-text-rx',
              peerName: 'Text Receiver',
              peerType: 'phone',
              text: 'Should be declined',
            },
            localDevice: senderLocalDevice,
          }),
        /declined/i
      );
      assert.equal(receivedTexts.length, 1, 'Declined text must not emit onTextMessage');
      acceptText = true;

      // 3) Text item > 64 KB is rejected with HTTP 413 without prompting
      const reqCountBeforeOversize = textIncomingReqs.length;
      const oversizeRes = await postJson('http://127.0.0.1:47563/request', {
        id: 'sender-oversize',
        name: 'Oversize Sender',
        type: 'pc',
        files: [
          {
            fileId: 'txt-big',
            name: 'message.txt',
            size: MAX_TEXT_MESSAGE_BYTES + 1,
            mime: 'text/plain',
            kind: 'text',
          },
        ],
      });
      assert.equal(oversizeRes.status, 413, 'Text > 64 KB must return HTTP 413');
      assert.equal(textIncomingReqs.length, reqCountBeforeOversize, 'Oversize text must not prompt user');

      // 4) Bad SHA-256 on text upload returns 422 and does NOT emit onTextMessage
      const badBody = Buffer.from('tampered text', 'utf8');
      const badReq = await postJson('http://127.0.0.1:47563/request', {
        id: 'sender-bad-sha',
        name: 'Bad SHA',
        type: 'pc',
        files: [
          {
            fileId: 'txt-bad',
            name: 'message.txt',
            size: badBody.length,
            mime: 'text/plain',
            kind: 'text',
            sha256: '0'.repeat(64),
          },
        ],
      });
      assert.equal(badReq.status, 200);
      const badStatus = await new Promise<number>((resolve, reject) => {
        const u = new URL(
          `http://127.0.0.1:47563/upload?token=${encodeURIComponent(String(badReq.json.token))}&fileId=txt-bad`
        );
        const r = http.request(
          {
            hostname: u.hostname,
            port: u.port,
            path: `${u.pathname}${u.search}`,
            method: 'POST',
            headers: {
              'Content-Type': 'text/plain; charset=utf-8',
              'Content-Length': badBody.length,
            },
          },
          (res) => {
            res.resume();
            res.on('end', () => resolve(res.statusCode ?? 0));
          }
        );
        r.on('error', reject);
        r.end(badBody);
      });
      assert.equal(badStatus, 422, 'Mismatched SHA-256 on text upload must return 422');
      assert.equal(receivedTexts.length, 1, 'Checksum-failed text must not emit onTextMessage');

      // 5) Deferred-commit text upload (X-localdrop-Defer-Commit: 1 + POST /commit) stays in memory
      const deferText = 'Deferred text payload';
      const deferBuf = Buffer.from(deferText, 'utf8');
      const deferSha = sha256(deferBuf);
      const deferReq = await postJson('http://127.0.0.1:47563/request', {
        id: 'sender-defer',
        name: 'Defer Sender',
        type: 'pc',
        files: [
          {
            fileId: 'txt-defer',
            name: 'message.txt',
            size: deferBuf.length,
            mime: 'text/plain',
            kind: 'text',
            sha256: deferSha,
          },
        ],
      });
      assert.equal(deferReq.status, 200);
      const deferTok = String(deferReq.json.token);
      const deferUploadStatus = await new Promise<number>((resolve, reject) => {
        const u = new URL(
          `http://127.0.0.1:47563/upload?token=${encodeURIComponent(deferTok)}&fileId=txt-defer`
        );
        const r = http.request(
          {
            hostname: u.hostname,
            port: u.port,
            path: `${u.pathname}${u.search}`,
            method: 'POST',
            headers: {
              'Content-Type': 'text/plain; charset=utf-8',
              'Content-Length': deferBuf.length,
              'X-localdrop-Defer-Commit': '1',
            },
          },
          (res) => {
            res.resume();
            res.on('end', () => resolve(res.statusCode ?? 0));
          }
        );
        r.on('error', reject);
        r.end(deferBuf);
      });
      assert.equal(deferUploadStatus, 200);
      assert.equal(receivedTexts.length, 1, 'Deferred text must wait for /commit');

      const commitRes = await postJson(
        `http://127.0.0.1:47563/commit?token=${encodeURIComponent(deferTok)}&fileId=txt-defer`,
        { sha256: deferSha }
      );
      assert.equal(commitRes.status, 200);
      assert.equal(receivedTexts.length, 2);
      assert.equal(receivedTexts[1].text, deferText);
      assert.deepEqual(
        await fs.promises.readdir(textDlDir),
        [],
        'Deferred text must never write files to Downloads'
      );
    } finally {
      textClient.close();
      await textServer.stop();
    }

    console.log('PASS 18: Text sharing via POST /request & /upload (kind:"text"), 64 KB cap, decline/checksum checks, defer-commit, and zero Downloads writes verified');

    // ------------------------------------------------------------------
    // PASS 19: Auto-receive (Off / Trusted / Everyone) & secret pairing tokens
    // ------------------------------------------------------------------
    const trustUserDir = path.join(tmpRoot, 'trust-userdata');
    const trustDlDir = path.join(tmpRoot, 'trust-downloads');
    await fs.promises.mkdir(trustUserDir, { recursive: true });
    await fs.promises.mkdir(trustDlDir, { recursive: true });

    // Legacy settings.json without autoReceive must default to "off"
    await fs.promises.writeFile(
      path.join(trustUserDir, 'settings.json'),
      JSON.stringify({
        deviceName: 'Trust PC',
        deviceType: 'desktop',
        downloadDir: trustDlDir,
        port: 47565,
        maxConcurrentFiles: 2,
        preserveFolders: true,
        verifySha256: true,
      }),
      'utf8'
    );
    const trustStore = new MainStateStore(trustUserDir, trustDlDir);
    assert.equal(trustStore.getSettings().autoReceive, 'off', 'Default autoReceive must be off');

    let autoMode: AutoReceiveMode = 'off';
    const promptedRequests: IncomingRequest[] = [];
    const promptedStreams: IncomingStreamRequest[] = [];
    const autoAcceptedEvents: AutoAcceptedEvent[] = [];
    const trustTexts: TextMessage[] = [];
    let trustOnAccept = true;

    const trustServer = new LocalDropServer({
      getIdentity: () => ({ id: 'trust-rx-id', name: 'Trust PC', type: 'desktop', os: 'Windows', port: 47565 }),
      getSettings: () => ({
        ...trustStore.getSettings(),
        downloadDir: trustDlDir,
        port: 47565,
        autoReceive: autoMode,
      }),
      onIncomingRequest: (req) => {
        promptedRequests.push(req);
        trustServer.resolveIncomingDecision(req.id, true, undefined, trustOnAccept);
      },
      onTransferEvent: () => {},
      onTextMessage: (msg) => trustTexts.push(msg),
      isTrustedSender: (deviceId, token) => trustStore.verifyTrustedDevice(deviceId, token),
      trustSender: (device) => trustStore.addTrustedDevice(device),
      onAutoAccepted: (ev) => autoAcceptedEvents.push(ev),
      onIncomingStreamRequest: (sreq) => {
        promptedStreams.push(sreq);
        trustServer.resolveIncomingStreamDecision(sreq.streamId, false);
      },
    });
    await trustServer.start(47565);

    const trustClient = new LocalDropClient();
    try {
      // Seed an existing file to verify auto-receive never overwrites
      await fs.promises.writeFile(path.join(trustDlDir, 'note.txt'), 'ORIGINAL', 'utf8');

      // 1) Initial manual accept with "Always accept" checked issues secret pairing token
      const pairReq = await postJson('http://127.0.0.1:47565/request', {
        id: 'trusted-phone-1',
        name: 'Trusted Phone',
        type: 'mobile',
        files: [{ fileId: 'f-pair', name: 'hello.txt', size: 5 }],
      });
      assert.equal(pairReq.status, 200);
      assert.equal(promptedRequests.length, 1, 'Off mode must prompt');
      const issuedToken = String(pairReq.json.trustToken ?? '');
      assert.ok(issuedToken.length >= 32, 'Manual accept with Always accept must return secret token');
      // UI list must NOT expose tokenHash
      const publicList = trustStore.getTrustedDevices();
      assert.equal(publicList.length, 1);
      assert.equal('tokenHash' in publicList[0], false, 'tokenHash must never be exposed to renderer');
      // Persisted file stores hash only, never raw token
      const rawTrustedJson = await fs.promises.readFile(path.join(trustUserDir, 'trusted-devices.json'), 'utf8');
      assert.equal(rawTrustedJson.includes(issuedToken), false, 'Raw pairing token must not be saved on receiver');

      // 2) Switch to Trusted devices only: same device id WITHOUT token or with WRONG token MUST prompt!
      autoMode = 'trusted';
      trustOnAccept = false;
      const promptsBeforeSpoof = promptedRequests.length;

      const noTokenRes = await postJson('http://127.0.0.1:47565/request', {
        id: 'trusted-phone-1',
        name: 'Trusted Phone',
        type: 'mobile',
        files: [{ fileId: 'f-notok', name: 'spoof.txt', size: 5 }],
      });
      assert.equal(noTokenRes.status, 200);
      assert.equal(promptedRequests.length, promptsBeforeSpoof + 1, 'Same id/name without token must still prompt');

      const wrongTokenRes = await postJson('http://127.0.0.1:47565/request', {
        id: 'trusted-phone-1',
        name: 'Trusted Phone',
        type: 'mobile',
        trustToken: 'x'.repeat(43),
        files: [{ fileId: 'f-badtok', name: 'spoof2.txt', size: 5 }],
      });
      assert.equal(wrongTokenRes.status, 200);
      assert.equal(promptedRequests.length, promptsBeforeSpoof + 2, 'Wrong secret token must still prompt');

      // 3) Valid secret token auto-accepts files WITHOUT prompt and NEVER overwrites existing note.txt
      const promptsBeforeValid = promptedRequests.length;
      const newPayload = Buffer.from('NEW-DATA-123', 'utf8');
      const autoFileReq = await postJson('http://127.0.0.1:47565/request', {
        id: 'trusted-phone-1',
        name: 'Trusted Phone',
        type: 'mobile',
        trustToken: issuedToken,
        files: [{ fileId: 'f-auto1', name: 'note.txt', size: newPayload.length, sha256: sha256(newPayload) }],
      });
      assert.equal(autoFileReq.status, 200);
      assert.equal(promptedRequests.length, promptsBeforeValid, 'Verified trusted device must NOT prompt');
      assert.equal(autoAcceptedEvents.length, 1);
      assert.equal(autoAcceptedEvents[0].senderName, 'Trusted Phone');
      assert.equal(autoAcceptedEvents[0].isText, false);

      const uploadAutoStatus = await new Promise<number>((resolve, reject) => {
        const u = new URL(
          `http://127.0.0.1:47565/upload?token=${encodeURIComponent(String(autoFileReq.json.token))}&fileId=f-auto1`
        );
        const r = http.request(
          {
            hostname: u.hostname,
            port: u.port,
            path: `${u.pathname}${u.search}`,
            method: 'POST',
            headers: { 'Content-Length': newPayload.length },
          },
          (res) => {
            res.resume();
            res.on('end', () => resolve(res.statusCode ?? 0));
          }
        );
        r.on('error', reject);
        r.end(newPayload);
      });
      assert.equal(uploadAutoStatus, 200);
      assert.equal(
        await fs.promises.readFile(path.join(trustDlDir, 'note.txt'), 'utf8'),
        'ORIGINAL',
        'Auto-receive must NEVER overwrite existing file'
      );
      assert.equal(
        await fs.promises.readFile(path.join(trustDlDir, 'note (1).txt'), 'utf8'),
        'NEW-DATA-123',
        'Auto-receive must save colliding file with (1) suffix'
      );

      // 4) Valid secret token auto-accepts text messages without prompt or Downloads writes
      await trustClient.sendText({
        input: {
          ip: '127.0.0.1',
          port: 47565,
          peerId: 'trust-rx-id',
          peerName: 'Trust PC',
          peerType: 'desktop',
          text: 'Hello trusted auto-receive!',
        },
        localDevice: {
          id: 'trusted-phone-1',
          name: 'Trusted Phone',
          type: 'phone',
          os: 'Android',
          ip: '127.0.0.1',
          ips: ['127.0.0.1'],
          port: 47566,
          subnet: '127.0.0.0/24',
          online: true,
        },
        trustToken: issuedToken,
      });
      assert.equal(promptedRequests.length, promptsBeforeValid, 'Trusted text must NOT prompt');
      assert.equal(trustTexts.length, 1);
      assert.equal(trustTexts[0].text, 'Hello trusted auto-receive!');
      assert.equal(autoAcceptedEvents.length, 2);
      assert.equal(autoAcceptedEvents[1].isText, true);

      // 5) Removing trusted device immediately revokes its secret token
      await trustStore.removeTrustedDevice('trusted-phone-1');
      assert.equal(trustStore.getTrustedDevices().length, 0);
      const revokedRes = await postJson('http://127.0.0.1:47565/request', {
        id: 'trusted-phone-1',
        name: 'Trusted Phone',
        type: 'mobile',
        trustToken: issuedToken,
        files: [{ fileId: 'f-revoked', name: 'after-remove.txt', size: 5 }],
      });
      assert.equal(revokedRes.status, 200);
      assert.equal(promptedRequests.length, promptsBeforeValid + 1, 'Removed device token must be revoked');

      // 6) Everyone mode auto-accepts unknown senders, blocks unsafe paths, and STILL prompts for streaming!
      autoMode = 'everyone';
      const promptsBeforeEveryone = promptedRequests.length;
      const everyoneRes = await postJson('http://127.0.0.1:47565/request', {
        id: 'stranger-99',
        name: 'Guest Laptop',
        type: 'pc',
        files: [{ fileId: 'f-guest', name: 'photo.jpg', size: 10 }],
      });
      assert.equal(everyoneRes.status, 200);
      assert.equal(promptedRequests.length, promptsBeforeEveryone, 'Everyone mode must auto-accept files');
      assert.equal(autoAcceptedEvents[autoAcceptedEvents.length - 1].senderName, 'Guest Laptop');

      const traversalRes = await postJson('http://127.0.0.1:47565/request', {
        id: 'stranger-99',
        name: 'Guest Laptop',
        type: 'pc',
        folderName: 'SafeFolder',
        files: [{ fileId: 'f-trav', name: 'evil.txt', relativePath: '../../evil.txt', size: 10 }],
      });
      // Sanitized inside SafeFolder (never escapes downloadDir)
      assert.equal(traversalRes.status, 200);
      assert.equal(fs.existsSync(path.join(tmpRoot, 'evil.txt')), false, 'Traversal path must never escape');

      const streamRes = await postJson('http://127.0.0.1:47565/stream-request', {
        id: 'stranger-99',
        name: 'Guest Laptop',
        streamId: 'stream-ask-1',
        fileName: 'clip.mp4',
        size: 1024,
        mime: 'video/mp4',
        url: 'http://127.0.0.1:47599/stream/stream-ask-1/clip.mp4?key=test_stream_key_1234567890abcdef',
      });
      assert.equal(streamRes.status, 403, 'Streaming must still require manual Accept/Decline in Everyone mode');
      assert.equal(promptedStreams.length, 1, 'Stream request must still prompt user');
    } finally {
      trustClient.close();
      await trustServer.stop();
    }

    console.log('PASS 19: Auto-receive (Off/Trusted/Everyone), secret token verification & revocation, no-overwrite, notifications, and stream prompts verified');

    // 20. Stream player selection: detection, preference resolution, URL validation,
    // and spawn-based launch (shell:false, URL as separate arg, error handling)
    const winJoin = path.win32.join;
    const fakeEnv = {
      ProgramFiles: 'C:\\Program Files',
      'ProgramFiles(x86)': 'C:\\Program Files (x86)',
      LOCALAPPDATA: 'C:\\Users\\Test\\AppData\\Local',
      PATH: 'C:\\Tools',
    };
    const fakeFiles = new Set([
      winJoin('C:\\Program Files', 'VideoLAN', 'VLC', 'vlc.exe'),
      winJoin('C:\\Program Files', 'DAUM', 'PotPlayer', 'PotPlayerMini64.exe'),
      winJoin('C:\\Tools', 'mpv.exe'),
    ]);
    const detected = detectInstalledStreamPlayers({
      platform: 'win32',
      env: fakeEnv,
      fileExists: (p) => fakeFiles.has(p),
    });
    assert.deepEqual(
      detected.map((p) => p.id),
      ['vlc', 'mpv', 'potplayer'],
      'Installed players must be detected from standard dirs and PATH'
    );
    assert.equal(
      resolveStreamPlayer('vlc', { preference: 'vlc' }, {
        platform: 'win32',
        env: fakeEnv,
        fileExists: (p) => fakeFiles.has(p),
      }).path,
      winJoin('C:\\Program Files', 'VideoLAN', 'VLC', 'vlc.exe')
    );
    const missingResolved = resolveStreamPlayer('mpc-hc', { preference: 'mpc-hc' }, {
      platform: 'win32',
      env: fakeEnv,
      fileExists: (p) => fakeFiles.has(p),
    });
    assert.ok(missingResolved.error, 'Missing player must return an actionable error');

    const customExePath = path.join(tmpRoot, 'custom-player.exe');
    await fs.promises.writeFile(customExePath, 'stub');
    const stateWithCustom = buildStreamPlayerState(
      { preference: 'custom', customPath: customExePath },
      { platform: 'win32', env: fakeEnv, fileExists: (p) => fakeFiles.has(p) }
    );
    assert.equal(stateWithCustom.preference, 'custom');
    assert.ok(stateWithCustom.players.some((p) => p.id === 'custom' && p.available));

    const customStreamUrl =
      'http://127.0.0.1:45455/stream/stream-player-1/clip.mp4?key=test_stream_key_1234567890abcdef';
    assert.equal(isLocalDropStreamUrl(customStreamUrl, 'stream-player-1'), true);
    assert.equal(isLocalDropStreamUrl('file:///etc/passwd'), false);
    assert.equal(
      isLocalDropStreamUrl(customStreamUrl, 'different-stream'),
      false,
      'Stream id in URL must match expected stream id'
    );

    class FakeChild extends EventEmitter {
      unref(): void {}
    }
    let capturedLaunch: { exe: string; args: string[]; options: Record<string, unknown> } | null = null;
    const fakeSpawn = ((exe: string, args: string[], options: Record<string, unknown>) => {
      capturedLaunch = { exe, args, options };
      const child = new FakeChild();
      queueMicrotask(() => {
        child.emit('spawn');
        queueMicrotask(() => child.emit('exit', 0, null));
      });
      return child;
    }) as unknown as Parameters<typeof launchPlayerWithUrl>[2] extends infer O
      ? O extends { spawnImpl?: infer S }
        ? S
        : never
      : never;
    const launched = await launchPlayerWithUrl(customExePath, customStreamUrl, {
      spawnImpl: fakeSpawn,
      startupTimeoutMs: 100,
    });
    assert.equal(launched.opened, true);
    assert.ok(capturedLaunch);
    assert.equal(capturedLaunch!.options.shell, false, 'Chosen player must never launch through a shell');
    assert.deepEqual(capturedLaunch!.args, [customStreamUrl], 'URL must be passed as a separate argument');
    assert.equal(capturedLaunch!.exe, customExePath);

    const failingSpawn = (() => {
      const child = new FakeChild();
      queueMicrotask(() => child.emit('error', new Error('ENOENT')));
      return child;
    }) as unknown as typeof fakeSpawn;
    const failedLaunch = await launchPlayerWithUrl(customExePath, customStreamUrl, {
      spawnImpl: failingSpawn,
    });
    assert.equal(failedLaunch.opened, false);
    assert.ok(failedLaunch.error?.includes('failed to launch'));

    const savedPlayerStore = new MainStateStore(path.join(tmpRoot, 'player-state'), path.join(tmpRoot, 'player-dl'));
    await savedPlayerStore.setStreamPlayerPrefs({
      preference: 'custom',
      customPath: customExePath,
    });
    const reloadedPlayerStore = new MainStateStore(path.join(tmpRoot, 'player-state'), path.join(tmpRoot, 'player-dl'));
    assert.equal(reloadedPlayerStore.getStreamPlayerPrefs().preference, 'custom');
    assert.equal(reloadedPlayerStore.getStreamPlayerPrefs().customPath, customExePath);

    console.log('PASS 20: Stream player detection, preference persistence, URL validation, and shell-free spawn launch verified');
  } finally {
    await fs.promises.rm(tmpRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
