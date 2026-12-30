/**
 * LocalDrop LAN transfer benchmark (pure Node.js loopback).
 *
 * Usage:
 *   npx tsx scripts/benchmark-transfer.ts              # run large + small workloads against current src/main
 *   npx tsx scripts/benchmark-transfer.ts --sweep      # also sweep stream buffer sizes 256 KB .. 4 MB
 *   npx tsx scripts/benchmark-transfer.ts --json       # emit machine-readable JSON summary
 *
 * Workloads:
 *   1. Large files: 2 x 64 MB (128 MB total)
 *   2. Small files: 120 x 256 KB (30 MB total)
 *
 * Note: Runs over 127.0.0.1 loopback + local temp filesystem (page cache).
 * Real Wi-Fi / hotspot throughput, radio power-save latency, and physical
 * storage I/O must be measured on actual two-device hardware.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { MainStateStore } from '../src/main/state';
import { LocalDropServer } from '../src/main/server';
import { LocalDropClient } from '../src/main/client';
import type { TransferProgressEvent } from '../src/shared/protocol';

const LARGE_FILE_COUNT = 2;
const LARGE_FILE_BYTES = 64 * 1024 * 1024; // 64 MB each = 128 MB total
const SMALL_FILE_COUNT = 120;
const SMALL_FILE_BYTES = 256 * 1024; // 256 KB each = 30 MB total

export interface WorkloadResult {
  workload: string;
  totalBytes: number;
  fileCount: number;
  elapsedMs: number;
  mbPerSec: number;
  tcpConnections: number;
  clientUiEvents: number;
  clientEventsPerSec: number;
  serverUiEvents: number;
  serverEventsPerSec: number;
  peakRssDeltaMb: number;
  sha256Verified: boolean;
}

export interface SweepRow {
  bufferLabel: string;
  bufferBytes: number;
  mbPerSec: number;
  elapsedMs: number;
  peakRssDeltaMb: number;
}

function fmtMb(bytes: number): string {
  return (bytes / (1024 * 1024)).toFixed(1);
}

async function generateFixtureFile(filePath: string, sizeBytes: number): Promise<string> {
  const hash = crypto.createHash('sha256');
  const pattern = crypto.randomBytes(64 * 1024);
  const ws = fs.createWriteStream(filePath, { highWaterMark: 1024 * 1024 });
  let remaining = sizeBytes;

  await new Promise<void>((resolve, reject) => {
    ws.on('error', reject);
    ws.on('finish', resolve);
    const writeNext = () => {
      while (remaining > 0) {
        const chunk = remaining >= pattern.length ? pattern : pattern.subarray(0, remaining);
        hash.update(chunk);
        remaining -= chunk.length;
        if (!ws.write(chunk)) {
          ws.once('drain', writeNext);
          return;
        }
      }
      ws.end();
    };
    writeNext();
  });

  return hash.digest('hex');
}

async function runAppWorkload(params: {
  name: string;
  files: Array<{ path: string; size: number; sha256: string }>;
  folderPath?: string;
  folderName?: string;
  maxConcurrentFiles: number;
  userDataDir: string;
  downloadDir: string;
}): Promise<WorkloadResult> {
  const store = new MainStateStore(params.userDataDir, params.downloadDir);
  const settings = {
    ...store.getSettings(),
    downloadDir: params.downloadDir,
    maxConcurrentFiles: params.maxConcurrentFiles,
    verifySha256: true,
    preserveFolders: true,
  };

  let clientUiEvents = 0;
  let serverUiEvents = 0;
  let tcpConnections = 0;
  let clientDigests = new Map<string, string>();
  let serverDigests = new Map<string, string>();

  let resolveClientDone!: () => void;
  let rejectClientDone!: (err: Error) => void;
  const clientDone = new Promise<void>((res, rej) => {
    resolveClientDone = res;
    rejectClientDone = rej;
  });

  let resolveServerDone!: () => void;
  let rejectServerDone!: (err: Error) => void;
  const serverDone = new Promise<void>((res, rej) => {
    resolveServerDone = res;
    rejectServerDone = rej;
  });

  const handleServerEvent = (ev: TransferProgressEvent) => {
    if (ev.type === 'progress' || ev.type === 'file-complete') serverUiEvents += 1;
    if (ev.fileSha256) serverDigests.set(ev.fileSha256.fileId, ev.fileSha256.sha256);
    if (ev.type === 'completed') {
      for (const f of ev.files) {
        if (f.sha256) serverDigests.set(f.id, f.sha256);
      }
      resolveServerDone();
    } else if (ev.type === 'failed' || ev.type === 'cancelled') {
      rejectServerDone(new Error(ev.errorMessage ?? `Server transfer ${ev.type}`));
    }
  };

  const server = new LocalDropServer({
    getIdentity: () => ({
      id: 'bench-receiver-01',
      name: 'Benchmark Receiver',
      type: 'desktop',
      os: 'Benchmark',
      port: 0,
    }),
    getSettings: () => settings,
    onIncomingRequest: (req) => {
      server.resolveIncomingDecision(req.id, true);
    },
    onTransferEvent: handleServerEvent,
  });

  await server.start(0);
  const rawServer = (server as unknown as { server: http.Server }).server;
  rawServer.on('connection', () => {
    tcpConnections += 1;
  });
  const addr = rawServer.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;

  const client = new LocalDropClient();
  const totalBytes = params.files.reduce((sum, f) => sum + f.size, 0);

  if (global.gc) global.gc();
  const startRss = process.memoryUsage().rss;
  let peakRss = startRss;
  const rssTimer = setInterval(() => {
    const rss = process.memoryUsage().rss;
    if (rss > peakRss) peakRss = rss;
  }, 15);

  const startedAt = performance.now();

  try {
    await client.sendFiles({
      input: {
        peerId: 'bench-receiver-01',
        peerName: 'Benchmark Receiver',
        peerType: 'desktop',
        ip: '127.0.0.1',
        port,
        filePaths: params.folderPath ? [] : params.files.map((f) => f.path),
        folderPath: params.folderPath,
        folderName: params.folderName,
      },
      localDevice: {
        id: 'bench-sender-01',
        name: 'Benchmark Sender',
        type: 'desktop',
        os: 'Benchmark',
        ip: '127.0.0.1',
        port: 53318,
        subnet: '255.0.0.0',
        online: true,
      },
      maxConcurrentFiles: params.maxConcurrentFiles,
      verifySha256: true,
      onEvent: (ev) => {
        if (ev.type === 'progress' || ev.type === 'file-complete') clientUiEvents += 1;
        if (ev.fileSha256) clientDigests.set(ev.fileSha256.fileId, ev.fileSha256.sha256);
        if (ev.type === 'completed') {
          for (const f of ev.files) {
            if (f.sha256) clientDigests.set(f.id, f.sha256);
          }
          resolveClientDone();
        } else if (ev.type === 'failed' || ev.type === 'cancelled') {
          rejectClientDone(new Error(ev.errorMessage ?? `Client transfer ${ev.type}`));
        }
      },
    });

    await Promise.all([clientDone, serverDone]);
  } finally {
    clearInterval(rssTimer);
    const maybeClose = (client as unknown as { close?: () => void }).close;
    if (typeof maybeClose === 'function') maybeClose.call(client);
    await server.stop();
  }

  const elapsedMs = performance.now() - startedAt;
  const elapsedSec = Math.max(0.001, elapsedMs / 1000);
  const mbPerSec = totalBytes / (1024 * 1024) / elapsedSec;

  const expectedSet = new Set(params.files.map((f) => f.sha256));
  const clientAllMatch =
    clientDigests.size === params.files.length &&
    Array.from(clientDigests.values()).every((d) => expectedSet.has(d));
  const serverAllMatch =
    serverDigests.size === params.files.length &&
    Array.from(serverDigests.values()).every((d) => expectedSet.has(d));

  return {
    workload: params.name,
    totalBytes,
    fileCount: params.files.length,
    elapsedMs: Number(elapsedMs.toFixed(1)),
    mbPerSec: Number(mbPerSec.toFixed(1)),
    tcpConnections,
    clientUiEvents,
    clientEventsPerSec: Number((clientUiEvents / elapsedSec).toFixed(1)),
    serverUiEvents,
    serverEventsPerSec: Number((serverUiEvents / elapsedSec).toFixed(1)),
    peakRssDeltaMb: Number(Math.max(0, (peakRss - startRss) / (1024 * 1024)).toFixed(1)),
    sha256Verified: clientAllMatch && serverAllMatch,
  };
}

/**
 * Isolated buffer-size sweep (256 KB .. 4 MB) over HTTP keep-alive loopback
 * with inline SHA-256 hashing on both ends and backpressure via pipeline().
 */
async function runBufferSweep(
  srcFile: string,
  fileSize: number,
  outDir: string
): Promise<SweepRow[]> {
  const sizes: Array<{ label: string; bytes: number }> = [
    { label: '256 KB', bytes: 256 * 1024 },
    { label: '512 KB', bytes: 512 * 1024 },
    { label: '1 MB', bytes: 1024 * 1024 },
    { label: '2 MB', bytes: 2 * 1024 * 1024 },
    { label: '4 MB', bytes: 4 * 1024 * 1024 },
  ];

  const rows: SweepRow[] = [];

  for (const cfg of sizes) {
    const destFile = path.join(outDir, `sweep-${cfg.bytes}.bin`);
    const server = http.createServer((req, res) => {
      const hasher = crypto.createHash('sha256');
      const meter = new Transform({
        highWaterMark: cfg.bytes,
        transform(chunk: Buffer, _enc, cb) {
          hasher.update(chunk);
          cb(null, chunk);
        },
      });
      const ws = fs.createWriteStream(destFile, { highWaterMark: cfg.bytes });
      void pipeline(req, meter, ws)
        .then(() => {
          const body = JSON.stringify({ sha256: hasher.digest('hex') });
          res.writeHead(200, {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(body),
          });
          res.end(body);
        })
        .catch(() => {
          if (!res.headersSent) res.writeHead(500);
          res.end();
        });
    });
    server.on('connection', (sock) => sock.setNoDelay(true));
    server.keepAliveTimeout = 30_000;

    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });

    // Warm-up run + 2 timed runs averaged
    const runOnce = async () => {
      await new Promise<void>((resolve, reject) => {
        const req = http.request(
          {
            hostname: '127.0.0.1',
            port,
            path: '/upload',
            method: 'PUT',
            agent,
            headers: {
              'Content-Length': fileSize,
              'Content-Encoding': 'identity',
            },
          },
          (res) => {
            res.resume();
            res.on('end', () => (res.statusCode === 200 ? resolve() : reject(new Error(`status ${res.statusCode}`))));
          }
        );
        req.on('error', reject);
        const hasher = crypto.createHash('sha256');
        const meter = new Transform({
          highWaterMark: cfg.bytes,
          transform(chunk: Buffer, _enc, cb) {
            hasher.update(chunk);
            cb(null, chunk);
          },
        });
        const rs = fs.createReadStream(srcFile, { highWaterMark: cfg.bytes });
        void pipeline(rs, meter, req).catch(reject);
      });
    };

    const startRss = process.memoryUsage().rss;
    let peakRss = startRss;
    const t = setInterval(() => {
      const r = process.memoryUsage().rss;
      if (r > peakRss) peakRss = r;
    }, 10);

    // 3 iterations, take median
    const times: number[] = [];
    for (let i = 0; i < 3; i += 1) {
      const t0 = performance.now();
      await runOnce();
      times.push(performance.now() - t0);
    }
    clearInterval(t);
    agent.destroy();
    await new Promise<void>((r) => server.close(() => r()));
    await fs.promises.unlink(destFile).catch(() => {});

    times.sort((a, b) => a - b);
    const medianMs = times[1];
    rows.push({
      bufferLabel: cfg.label,
      bufferBytes: cfg.bytes,
      elapsedMs: Number(medianMs.toFixed(1)),
      mbPerSec: Number((fileSize / (1024 * 1024) / Math.max(0.001, medianMs / 1000)).toFixed(1)),
      peakRssDeltaMb: Number(Math.max(0, (peakRss - startRss) / (1024 * 1024)).toFixed(1)),
    });
  }

  return rows;
}

async function main() {
  const args = new Set(process.argv.slice(2));
  const wantSweep = args.has('--sweep');
  const wantJson = args.has('--json');

  const tmpRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'localdrop-bench-'));
  try {
    const srcLargeDir = path.join(tmpRoot, 'src-large');
    const srcSmallDir = path.join(tmpRoot, 'src-small');
    const dlLargeDir = path.join(tmpRoot, 'dl-large');
    const dlSmallDir = path.join(tmpRoot, 'dl-small');
    const userDataDir = path.join(tmpRoot, 'userdata');
    const sweepDir = path.join(tmpRoot, 'sweep');

    await Promise.all([
      fs.promises.mkdir(srcLargeDir, { recursive: true }),
      fs.promises.mkdir(srcSmallDir, { recursive: true }),
      fs.promises.mkdir(dlLargeDir, { recursive: true }),
      fs.promises.mkdir(dlSmallDir, { recursive: true }),
      fs.promises.mkdir(userDataDir, { recursive: true }),
      fs.promises.mkdir(sweepDir, { recursive: true }),
    ]);

    const largeFiles: Array<{ path: string; size: number; sha256: string }> = [];
    for (let i = 0; i < LARGE_FILE_COUNT; i += 1) {
      const fp = path.join(srcLargeDir, `large_${i}.bin`);
      const sha256 = await generateFixtureFile(fp, LARGE_FILE_BYTES);
      largeFiles.push({ path: fp, size: LARGE_FILE_BYTES, sha256 });
    }

    const smallFiles: Array<{ path: string; size: number; sha256: string }> = [];
    for (let i = 0; i < SMALL_FILE_COUNT; i += 1) {
      const fp = path.join(srcSmallDir, `small_${i}.bin`);
      const sha256 = await generateFixtureFile(fp, SMALL_FILE_BYTES);
      smallFiles.push({ path: fp, size: SMALL_FILE_BYTES, sha256 });
    }

    const largeRes = await runAppWorkload({
      name: `Large files (${LARGE_FILE_COUNT} x ${fmtMb(LARGE_FILE_BYTES)} MB)`,
      files: largeFiles,
      maxConcurrentFiles: 3,
      userDataDir,
      downloadDir: dlLargeDir,
    });

    const smallRes = await runAppWorkload({
      name: `Small files (${SMALL_FILE_COUNT} x ${SMALL_FILE_BYTES / 1024} KB)`,
      files: smallFiles,
      folderPath: srcSmallDir,
      folderName: 'SmallBatch',
      maxConcurrentFiles: 3,
      userDataDir,
      downloadDir: dlSmallDir,
    });

    const smallRes6 = await runAppWorkload({
      name: `Small files (${SMALL_FILE_COUNT} x ${SMALL_FILE_BYTES / 1024} KB, max=6)`,
      files: smallFiles,
      folderPath: srcSmallDir,
      folderName: 'SmallBatch6',
      maxConcurrentFiles: 6,
      userDataDir,
      downloadDir: dlSmallDir,
    });

    const sweep = wantSweep
      ? await runBufferSweep(largeFiles[0].path, LARGE_FILE_BYTES, sweepDir)
      : undefined;

    const output = { results: [largeRes, smallRes, smallRes6], sweep };

    if (wantJson) {
      console.log(JSON.stringify(output, null, 2));
      return;
    }

    console.log('=== LocalDrop Transfer Benchmark (Loopback + Inline SHA-256) ===');
    for (const r of output.results) {
      console.log(
        `${r.workload}: ${r.mbPerSec} MB/s | ${r.elapsedMs} ms | TCP conns: ${r.tcpConnections} | ` +
          `UI events C/S: ${r.clientUiEvents} (${r.clientEventsPerSec}/s) / ${r.serverUiEvents} (${r.serverEventsPerSec}/s) | ` +
          `RSS delta: ${r.peakRssDeltaMb} MB | SHA-256 ok: ${r.sha256Verified}`
      );
    }

    if (sweep) {
      console.log('\n=== Stream Buffer Sweep (64 MB single file, median of 3 runs) ===');
      for (const s of sweep) {
        console.log(
          `${s.bufferLabel.padEnd(7)} -> ${String(s.mbPerSec).padStart(7)} MB/s | ${s.elapsedMs} ms | RSS delta: ${s.peakRssDeltaMb} MB`
        );
      }
    }
  } finally {
    await fs.promises.rm(tmpRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
