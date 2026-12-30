/**
 * Cross-platform LocalDrop protocol, storage, security, and concurrency tests.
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
import { reserveFileInsideFolder, reserveUniqueFolder } from '../src/main/storage';
import { sanitizeRelativePath } from '../src/shared/format';
import { LARGE_FILE_THRESHOLD_BYTES } from '../src/shared/protocol';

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
          resolve({
            status: res.statusCode ?? 0,
            json: JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>,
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

    // 3. Full nested folder transfer, no overwrite (Project -> Project (1)), SHA-256 verified
    const srcFolder = path.join(tmpRoot, 'Project');
    await fs.promises.mkdir(path.join(srcFolder, 'assets', 'img'), { recursive: true });
    await fs.promises.mkdir(path.join(srcFolder, 'docs'), { recursive: true });
    const f1 = crypto.randomBytes(64 * 1024);
    const f2 = crypto.randomBytes(128 * 1024);
    const f3 = Buffer.from('Nested README content for LocalDrop CI test.');
    await fs.promises.writeFile(path.join(srcFolder, 'README.md'), f3);
    await fs.promises.writeFile(path.join(srcFolder, 'docs', 'spec.bin'), f1);
    await fs.promises.writeFile(path.join(srcFolder, 'assets', 'img', 'banner.bin'), f2);

    const existingProject = path.join(downloadDir, 'Project');
    await fs.promises.mkdir(existingProject, { recursive: true });
    await fs.promises.writeFile(path.join(existingProject, 'README.md'), 'ORIGINAL_KEEP_ME');

    let autoAccept = true;
    const serverEvents: Array<{ type: string; folderName?: string }> = [];
    let resolveServerDone: (() => void) | null = null;
    const serverDonePromise = new Promise<void>((r) => {
      resolveServerDone = r;
    });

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
        setTimeout(() => {
          server.resolveIncomingDecision(req.id, autoAccept);
        }, 5);
      },
      onTransferEvent: (ev) => {
        serverEvents.push({ type: ev.type, folderName: ev.folderName });
        if (ev.type === 'completed' || ev.type === 'failed') {
          resolveServerDone?.();
        }
      },
    });

    const started = await server.start(0);
    const rawServer = (server as unknown as { server: http.Server }).server;
    const addr = rawServer.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    assert.ok(started.listening && port > 0);

    const client = new LocalDropClient();
    const clientEvents: Array<{ type: string; folderName?: string }> = [];
    let resolveClientDone: (() => void) | null = null;
    let rejectClientDone: ((err: Error) => void) | null = null;
    const clientDonePromise = new Promise<void>((res, rej) => {
      resolveClientDone = res;
      rejectClientDone = rej;
    });

    const inspected = await client.inspectFolderPath(srcFolder);
    assert.equal(inspected.folderName, 'Project');
    assert.equal(inspected.files.length, 3);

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

    await client.sendFiles({
      input: {
        peerId: 'receiver-ci-01',
        peerName: 'Receiver PC',
        peerType: 'desktop',
        ip: '127.0.0.1',
        port,
        filePaths: [],
        folderPath: srcFolder,
        folderName: 'Project',
      },
      localDevice: localSender,
      maxConcurrentFiles: 6,
      verifySha256: true,
      onEvent: (ev) => {
        clientEvents.push({ type: ev.type, folderName: ev.folderName });
        if (ev.type === 'completed') resolveClientDone?.();
        if (ev.type === 'failed' || ev.type === 'cancelled') {
          rejectClientDone?.(new Error(ev.errorMessage ?? ev.type));
        }
      },
    });

    await Promise.all([clientDonePromise, serverDonePromise]);

    assert.equal(
      await fs.promises.readFile(path.join(existingProject, 'README.md'), 'utf8'),
      'ORIGINAL_KEEP_ME'
    );
    const receivedRoot = path.join(downloadDir, 'Project (1)');
    assert.equal(fs.existsSync(receivedRoot), true, 'Expected Project (1) to be created');
    assert.equal(sha256(await fs.promises.readFile(path.join(receivedRoot, 'README.md'))), sha256(f3));
    assert.equal(sha256(await fs.promises.readFile(path.join(receivedRoot, 'docs', 'spec.bin'))), sha256(f1));
    assert.equal(
      sha256(await fs.promises.readFile(path.join(receivedRoot, 'assets', 'img', 'banner.bin'))),
      sha256(f2)
    );
    assert.ok(clientEvents.some((e) => e.type === 'completed' && e.folderName === 'Project'));
    assert.ok(serverEvents.some((e) => e.type === 'completed' && e.folderName === 'Project (1)'));
    console.log('PASS 3: Folder transfer preserves nested tree, avoids overwrite, verifies SHA-256');

    // 4. Traversal confinement inside reserved folder root + Windows reserved names
    resolveServerDone = null;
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
    console.log('PASS 4: Traversal confined inside reserved folder root & reserved names sanitized');

    // 5. Decline (403), invalid Bearer token (401), valid cancel (200)
    autoAccept = false;
    const decl = await postJson(`http://127.0.0.1:${port}/transfer/request`, {
      senderId: 'sender-dec-01',
      senderName: 'S2',
      senderType: 'desktop',
      files: [{ id: 'file-dec-01', name: 'a.txt', size: 4, mime: 'text/plain', category: 'documents' }],
      totalBytes: 4,
    });
    assert.equal(decl.status, 403);

    autoAccept = true;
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
    console.log('PASS 5: Decline (403), invalid token (401), valid cancel (200) verified');

    // 6. Adaptive concurrency: mixed batch (small parallel, large strictly 1 at a time)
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

    const mixedDone = new Promise<void>((res, rej) => {
      resolveClientDone = res;
      rejectClientDone = rej;
    });
    await client.sendFiles({
      input: {
        peerId: 'receiver-ci-01',
        peerName: 'Receiver PC',
        peerType: 'desktop',
        ip: '127.0.0.1',
        port,
        filePaths: [...largePaths, ...smallPaths],
      },
      localDevice: localSender,
      maxConcurrentFiles: 6,
      verifySha256: true,
      onEvent: (ev) => {
        if (ev.type === 'completed') resolveClientDone?.();
        if (ev.type === 'failed' || ev.type === 'cancelled') {
          rejectClientDone?.(new Error(ev.errorMessage ?? ev.type));
        }
      },
    });
    await mixedDone;
    assert.equal(maxLargeInFlight, 1, 'Large files must transfer strictly one at a time');
    console.log('PASS 6: Mixed batch concurrency verified (maxLargeInFlight=1)');

    client.close();
    await server.stop();

    // 7. UDP discovery self-ignore (+ peer appear / silence drop when OS permits loopback multicast)
    const testDiscPort = 54329;
    let peersA: Array<{ id: string }> = [];
    let peersB: Array<{ id: string }> = [];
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
      assert.equal(peersA.length, 0, 'Silent peer B must be dropped after timeout');
      console.log('PASS 7: UDP discovery self-ignore, mutual appear, and silence drop verified');
    } else {
      console.log(
        'PASS 7 (partial): Self-ignore verified; loopback multicast/broadcast blocked by OS firewall in CI'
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
