import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createLoopbackSidecarHandle,
  VisionSidecarManager,
  type VisionSidecarTransport,
} from '../../src/server/vision-sidecar-manager.ts';

interface StubSidecarServer {
  baseUrl: string;
  requests: Array<{ method: string; url: string; body?: unknown }>;
  setHealthMode: (mode: 'ready' | 'error_500' | 'hang') => void;
  setIndexMode: (mode: 'ok' | 'error_500') => void;
  close: () => Promise<void>;
}

async function startStubSidecarServer(): Promise<StubSidecarServer> {
  const requests: Array<{ method: string; url: string; body?: unknown }> = [];
  let healthMode: 'ready' | 'error_500' | 'hang' = 'ready';
  let indexMode: 'ok' | 'error_500' = 'ok';
  let indexImageCount = 3;
  let indexTargetCount = 2;

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const parsed = raw ? JSON.parse(raw) : undefined;
      requests.push({ method: req.method ?? 'GET', url: req.url ?? '/', body: parsed });

      if (req.url === '/health' && req.method === 'GET') {
        if (healthMode === 'hang') {
          // Intentionally do not respond to simulate request timeout
          return;
        }
        if (healthMode === 'error_500') {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ detail: 'CUDA OOM' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            status: 'ready',
            device: 'cuda',
            gpuName: 'NVIDIA GeForce RTX 5070 Ti',
            cudaAvailable: true,
            modelsLoaded: true,
            indexImageCount,
            indexTargetCount,
            pipelineVersion: 'birefnet-dinov2-vitl14_reg-lab-v1',
            errorMessage: null,
          }),
        );
        return;
      }

      if (req.url === '/index' && req.method === 'POST') {
        if (indexMode === 'error_500') {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ detail: 'Index failed' }));
          return;
        }
        const forceRebuild = Boolean(parsed?.forceRebuild);
        indexImageCount = 4;
        indexTargetCount = 2;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            targets: [],
            totalImages: 4,
            indexedCount: forceRebuild ? 4 : 1,
            skippedCount: forceRebuild ? 0 : 3,
            removedCount: 0,
            elapsedMs: 12,
          }),
        );
        return;
      }

      if (req.url === '/score' && req.method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            results: {
              'ebay:123': {
                score: 0.88,
                patchScore: 0.9,
                colorScore: 0.78,
                targetId: 'polar-bears',
                targetName: 'polar-bears',
                referenceImageId: 'polar-bears/full.png',
                referenceImageRelativePath: 'polar-bears/full.png',
                matchedPhotoUrl: 'https://example.com/1.jpg',
                matchedPhotoIndex: 0,
              },
            },
          }),
        );
        return;
      }

      if (req.url === '/shutdown' && req.method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      res.writeHead(404);
      res.end();
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind ephemeral loopback server');
  }

  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    requests,
    setHealthMode: (mode) => {
      healthMode = mode;
    },
    setIndexMode: (mode) => {
      indexMode = mode;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void>> = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ums-sidecar-mgr-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.useRealTimers();
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('VisionSidecarManager & loopback IPC lifecycle', () => {
  it('never spawns on construction and fails soft when Python venv is not installed', async () => {
    const dataDir = makeTempDir();
    let startCalls = 0;
    const transport: VisionSidecarTransport = {
      isInstalled: () => false,
      start: async () => {
        startCalls += 1;
        throw new Error('Should not start');
      },
    };

    const manager = new VisionSidecarManager({
      dataDir,
      getIdleTimeoutMinutes: () => 15,
      transport,
    });
    cleanups.push(() => manager.shutdown());

    expect(startCalls).toBe(0);
    const initial = await manager.getStatus();
    expect(initial).toMatchObject({
      status: 'not_installed',
      gpuName: null,
      cudaAvailable: false,
      modelsLoaded: false,
      idleTimeoutMinutes: 15,
      errorMessage: null,
    });

    const started = await manager.start();
    expect(started.status).toBe('not_installed');
    expect(startCalls).toBe(0);

    const indexed = await manager.indexReferences({ referenceDir: dataDir, forceRebuild: false });
    expect(indexed.ok).toBe(false);
    expect(indexed.status.status).toBe('not_installed');

    const scored = await manager.scoreBatch({
      referenceDir: dataDir,
      listings: [],
    });
    expect(scored.ok).toBe(false);
    expect(scored.status.status).toBe('not_installed');
  });

  it('lazily spawns, communicates over loopback 127.0.0.1 HTTP, and shuts down cleanly', async () => {
    const dataDir = makeTempDir();
    const stub = await startStubSidecarServer();
    cleanups.push(() => stub.close());

    let startCalls = 0;
    let stopCalls = 0;
    const transport: VisionSidecarTransport = {
      isInstalled: () => true,
      start: async () => {
        startCalls += 1;
        return createLoopbackSidecarHandle(stub.baseUrl, {
          onStop: () => {
            stopCalls += 1;
          },
        });
      },
    };

    const manager = new VisionSidecarManager({
      dataDir,
      getIdleTimeoutMinutes: () => 15,
      transport,
    });
    cleanups.push(() => manager.shutdown());

    // Idle before any action
    expect((await manager.getStatus()).status).toBe('idle');
    expect(startCalls).toBe(0);

    // Lazy start via start()
    const readyStatus = await manager.start();
    expect(startCalls).toBe(1);
    expect(readyStatus).toMatchObject({
      status: 'ready',
      gpuName: 'NVIDIA GeForce RTX 5070 Ti',
      cudaAvailable: true,
      modelsLoaded: true,
      indexImageCount: 3,
      indexTargetCount: 2,
    });

    // Incremental and force-rebuild indexing over loopback HTTP
    const indexRes = await manager.indexReferences({
      referenceDir: path.join(dataDir, 'refs'),
      forceRebuild: true,
    });
    expect(indexRes.ok).toBe(true);
    expect(indexRes.result).toMatchObject({
      totalImages: 4,
      indexedCount: 4,
      skippedCount: 0,
    });

    // Score batch over loopback HTTP
    const scoreRes = await manager.scoreBatch({
      referenceDir: path.join(dataDir, 'refs'),
      listings: [{ listingKey: 'ebay:123', photos: [] }],
    });
    expect(scoreRes.ok).toBe(true);
    expect(scoreRes.response?.results['ebay:123']?.score).toBeCloseTo(0.88);

    // Manual stop sends POST /shutdown and transitions back to idle
    const stopped = await manager.stop();
    expect(stopped.status).toBe('idle');
    expect(stopCalls).toBe(1);
    expect(stub.requests.some((r) => r.method === 'POST' && r.url === '/shutdown')).toBe(true);
  });

  it('unloads the sidecar automatically after the configured idle timeout', async () => {
    const dataDir = makeTempDir();
    const stub = await startStubSidecarServer();
    cleanups.push(() => stub.close());

    let stopCalls = 0;
    const transport: VisionSidecarTransport = {
      isInstalled: () => true,
      start: async () =>
        createLoopbackSidecarHandle(stub.baseUrl, {
          onStop: () => {
            stopCalls += 1;
          },
        }),
    };

    const manager = new VisionSidecarManager({
      dataDir,
      getIdleTimeoutMinutes: () => 2,
      idleTimeoutMs: 80,
      transport,
    });
    cleanups.push(() => manager.shutdown());

    await manager.start();
    expect((await manager.getStatus()).status).toBe('ready');
    expect(stopCalls).toBe(0);

    await vi.waitFor(
      () => {
        expect(stopCalls).toBe(1);
      },
      { timeout: 2_000 },
    );
    expect((await manager.getStatus()).status).toBe('idle');
  });

  it('recovers cleanly from sidecar HTTP 500 errors and request timeouts', async () => {
    const dataDir = makeTempDir();
    const stub = await startStubSidecarServer();
    cleanups.push(() => stub.close());

    const transport: VisionSidecarTransport = {
      isInstalled: () => true,
      start: async () =>
        createLoopbackSidecarHandle(stub.baseUrl, {
          requestTimeoutMs: 120,
        }),
    };

    const manager = new VisionSidecarManager({
      dataDir,
      getIdleTimeoutMinutes: () => 15,
      transport,
    });
    cleanups.push(() => manager.shutdown());

    await manager.start();

    // Simulate HTTP 500 on /index
    stub.setIndexMode('error_500');
    const failedIndex = await manager.indexReferences({
      referenceDir: dataDir,
      forceRebuild: false,
    });
    expect(failedIndex.ok).toBe(false);
    expect(failedIndex.status.errorMessage).toContain('Vision sidecar HTTP 500: Index failed');
    expect(failedIndex.status.errorMessage).not.toContain('{"detail"');

    // Simulate /health hang (timeout)
    stub.setHealthMode('hang');
    const erroredStatus = await manager.getStatus();
    expect(erroredStatus.status).toBe('error');
    expect(erroredStatus.errorMessage).toBeTruthy();

    // Recover once stub is healthy again
    stub.setHealthMode('ready');
    stub.setIndexMode('ok');
    const recovered = await manager.start();
    expect(recovered.status).toBe('ready');
    expect(recovered.errorMessage).toBeNull();
  });

  it('appends the last non-empty stderr line to HTTP 5xx errors when getStderrTail is provided', async () => {
    const stub = await startStubSidecarServer();
    cleanups.push(() => stub.close());
    stub.setIndexMode('error_500');

    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const handle = createLoopbackSidecarHandle(stub.baseUrl, {
        getStderrTail: () =>
          'Traceback (most recent call last):\nRuntimeError: Input type (float) and bias type (Half) mismatch\n\n',
      });

      await expect(
        handle.indexReferences({ referenceDir: '/tmp/refs', forceRebuild: false }),
      ).rejects.toThrow(
        /Vision sidecar HTTP 500.*\| stderr: RuntimeError: Input type \(float\) and bias type \(Half\) mismatch/,
      );
      expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('[vision-sidecar] stderr tail:'));
    } finally {
      errSpy.mockRestore();
    }
  });
});
