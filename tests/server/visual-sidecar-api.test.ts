import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp, type AppInstance } from '../../src/server/app.ts';
import type {
  VisionSidecarProcessHandle,
  VisionSidecarTransport,
} from '../../src/server/vision-sidecar-manager.ts';

const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c4944415408d763f8cfc000000301010018dd8db00000000049454e44ae426082',
  'hex',
);

const tempDirs: string[] = [];
const activeApps: AppInstance[] = [];

function createTempDir(prefix = 'ums-visual-api-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createFakeSidecarTransport(options: { installed?: boolean; failIndex?: boolean } = {}) {
  let startCount = 0;
  let stopCount = 0;
  const indexCalls: Array<{ referenceDir: string; forceRebuild?: boolean }> = [];

  const transport: VisionSidecarTransport = {
    isInstalled: () => options.installed ?? true,
    start: async (): Promise<VisionSidecarProcessHandle> => {
      startCount += 1;
      return {
        async health() {
          return {
            status: 'ready',
            device: 'cuda',
            gpuName: 'NVIDIA GeForce RTX 5070 Ti',
            cudaAvailable: true,
            modelsLoaded: true,
            indexImageCount: 1,
            indexTargetCount: 1,
            pipelineVersion: 'birefnet-dinov2-vitl14_reg-lab-v1',
            errorMessage: null,
          };
        },
        async indexReferences(req) {
          indexCalls.push(req);
          if (options.failIndex) {
            throw new Error('Simulated sidecar indexing error');
          }
          return {
            targets: [],
            totalImages: 1,
            indexedCount: req.forceRebuild ? 1 : 1,
            skippedCount: 0,
            removedCount: 0,
            elapsedMs: 5,
          };
        },
        async scoreBatch() {
          return { results: {} };
        },
        async stop() {
          stopCount += 1;
        },
      };
    },
  };

  return {
    transport,
    getStartCount: () => startCount,
    getStopCount: () => stopCount,
    indexCalls,
  };
}

afterEach(async () => {
  while (activeApps.length > 0) {
    const app = activeApps.pop();
    if (app) await app.shutdown();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('Hono Visual Sidecar API & fail-soft isolation', () => {
  it('reports not_installed and fails soft on rescan/rebuild while keeping settings & watchlist working', async () => {
    const dataDir = createTempDir();
    const refDir = createTempDir('ums-refs-');
    fs.writeFileSync(path.join(refDir, 'polar.png'), TINY_PNG);

    const fake = createFakeSidecarTransport({ installed: false });
    const instance = createApp({
      dataDir,
      env: {},
      visionSidecarTransport: fake.transport,
    });
    activeApps.push(instance);

    await instance.app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ settings: { referenceImagesDir: refDir } }),
    });

    const statusRes = await instance.app.request('/api/visual/status');
    expect(statusRes.status).toBe(200);
    expect(await statusRes.json()).toMatchObject({ status: 'not_installed' });

    const rebuildRes = await instance.app.request('/api/visual/index/rebuild', {
      method: 'POST',
    });
    expect(rebuildRes.status).toBe(200);
    expect(await rebuildRes.json()).toMatchObject({
      ok: false,
      status: { status: 'not_installed' },
      result: null,
    });

    const rescanRes = await instance.app.request('/api/visual/rescan', { method: 'POST' });
    expect(rescanRes.status).toBe(200);
    const rescanBody = await rescanRes.json();
    expect(rescanBody.targets).toHaveLength(1);
    expect(rescanBody.indexResult).toBeNull();
    expect(rescanBody.sidecarStatus.status).toBe('not_installed');

    // Normal watchlist & settings remain unaffected
    const watchlistRes = await instance.app.request('/api/watchlist');
    expect(watchlistRes.status).toBe(200);
  });

  it('supports lazy start, incremental rescan, force rebuild, manual stop, and app shutdown teardown', async () => {
    const dataDir = createTempDir();
    const refDir = createTempDir('ums-refs-');
    fs.writeFileSync(path.join(refDir, 'polar.png'), TINY_PNG);

    const fake = createFakeSidecarTransport({ installed: true });
    const instance = createApp({
      dataDir,
      env: {},
      visionSidecarTransport: fake.transport,
    });
    activeApps.push(instance);

    await instance.app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ settings: { referenceImagesDir: refDir } }),
    });

    // Never spawned on createApp()
    expect(fake.getStartCount()).toBe(0);
    const initialStatus = await (await instance.app.request('/api/visual/status')).json();
    expect(initialStatus.status).toBe('idle');

    // Start sidecar
    const startRes = await instance.app.request('/api/visual/sidecar/start', { method: 'POST' });
    expect(startRes.status).toBe(200);
    expect(await startRes.json()).toMatchObject({
      status: 'ready',
      gpuName: 'NVIDIA GeForce RTX 5070 Ti',
      cudaAvailable: true,
    });
    expect(fake.getStartCount()).toBe(1);

    // Rescan triggers incremental /index (forceRebuild: false)
    const rescanRes = await instance.app.request('/api/visual/rescan', { method: 'POST' });
    expect(rescanRes.status).toBe(200);
    const rescanBody = await rescanRes.json();
    expect(rescanBody.targets).toHaveLength(1);
    expect(rescanBody.indexResult).toMatchObject({ totalImages: 1, indexedCount: 1 });
    expect(fake.indexCalls[0]).toEqual({
      referenceDir: path.resolve(refDir),
      forceRebuild: false,
    });

    // Rebuild triggers forceRebuild: true
    const rebuildRes = await instance.app.request('/api/visual/index/rebuild', {
      method: 'POST',
    });
    expect(rebuildRes.status).toBe(200);
    expect(await rebuildRes.json()).toMatchObject({
      ok: true,
      result: { totalImages: 1, indexedCount: 1 },
    });
    expect(fake.indexCalls[1]).toEqual({
      referenceDir: path.resolve(refDir),
      forceRebuild: true,
    });

    // Stop sidecar
    const stopRes = await instance.app.request('/api/visual/sidecar/stop', { method: 'POST' });
    expect(stopRes.status).toBe(200);
    expect((await stopRes.json()).status).toBe('idle');
    expect(fake.getStopCount()).toBe(1);

    // Start again then verify app.shutdown() terminates it cleanly
    await instance.app.request('/api/visual/sidecar/start', { method: 'POST' });
    await instance.shutdown();
    expect(fake.getStopCount()).toBe(2);
  });

  it('fails soft on rescan when sidecar indexing errors', async () => {
    const dataDir = createTempDir();
    const refDir = createTempDir('ums-refs-');
    fs.writeFileSync(path.join(refDir, 'polar.png'), TINY_PNG);

    const fake = createFakeSidecarTransport({ installed: true, failIndex: true });
    const instance = createApp({
      dataDir,
      env: {},
      visionSidecarTransport: fake.transport,
    });
    activeApps.push(instance);

    await instance.app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ settings: { referenceImagesDir: refDir } }),
    });

    const rescanRes = await instance.app.request('/api/visual/rescan', { method: 'POST' });
    expect(rescanRes.status).toBe(200);
    const body = await rescanRes.json();
    expect(body.targets).toHaveLength(1);
    expect(body.indexResult).toBeNull();
    expect(body.sidecarStatus.status).toBe('error');
    expect(body.sidecarStatus.errorMessage).toContain('Simulated sidecar indexing error');
  });
});
