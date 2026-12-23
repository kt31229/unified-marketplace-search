import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseServerPort, type RunningServer, startServer } from '../../src/server/server.ts';

const tempDirs: string[] = [];
const runningServers: RunningServer[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (runningServers.length > 0) {
    const srv = runningServers.pop();
    if (srv) {
      await srv.stop();
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('parseServerPort', () => {
  it('defaults to 4173 and honors valid UMS_PORT overrides', () => {
    expect(parseServerPort(undefined)).toBe(4173);
    expect(parseServerPort('')).toBe(4173);
    expect(parseServerPort('4999')).toBe(4999);
    expect(() => parseServerPort('not-a-port')).toThrow();
    expect(() => parseServerPort('70000')).toThrow();
  });
});

describe('startServer lifecycle & 127.0.0.1 binding', () => {
  it('binds strictly to 127.0.0.1, serves SPA static files alongside /api/*, and shuts down cleanly', async () => {
    const dataDir = createTempDir('ums-srv-data-');
    const staticDir = createTempDir('ums-srv-static-');
    fs.mkdirSync(path.join(staticDir, 'assets'), { recursive: true });
    fs.writeFileSync(
      path.join(staticDir, 'index.html'),
      '<!doctype html><html><body>UMS App</body></html>',
    );
    fs.writeFileSync(path.join(staticDir, 'assets', 'main.js'), 'console.log("ok");');
    fs.writeFileSync(path.join(staticDir, 'favicon.svg'), '<svg></svg>');
    fs.writeFileSync(path.join(staticDir, 'app-icon.ico'), 'ico');

    const exitSpy = vi.fn();
    const openUrlSpy = vi.fn();
    const openFolderSpy = vi.fn();
    const teardownSpy = vi.fn();
    const running = await startServer({
      port: 0,
      dataDir,
      staticDir,
      env: {},
      exitProcess: exitSpy,
      registerSignalHandlers: false,
      openUrl: openUrlSpy,
      openFolder: openFolderSpy,
    });
    runningServers.push(running);
    running.registerTeardown(teardownSpy);

    const addr = running.server.address() as AddressInfo;
    expect(addr.address).toBe('127.0.0.1');
    expect(addr.port).toBeGreaterThan(0);

    const baseUrl = `http://127.0.0.1:${addr.port}`;
    const healthRes = await fetch(`${baseUrl}/api/health`);
    expect(healthRes.status).toBe(200);
    expect(await healthRes.json()).toEqual({
      ok: true,
      bindHost: '127.0.0.1',
      logPath: path.join(dataDir, 'logs', 'server.log'),
      browserSessions: {
        facebook: { activeContext: false, mode: null, inUse: false, lastUsedAtMs: 0 },
        poshmark: { activeContext: false, mode: null, inUse: false, lastUsedAtMs: 0 },
        mercari: { activeContext: false, mode: null, inUse: false, lastUsedAtMs: 0 },
      },
    });

    const openAppRes = await fetch(`${baseUrl}/api/system/open-app`, { method: 'POST' });
    expect(openAppRes.status).toBe(200);
    expect(await openAppRes.json()).toEqual({ ok: true, url: baseUrl });
    expect(openUrlSpy).toHaveBeenCalledWith(baseUrl);

    const customRefDir = path.join(dataDir, 'custom-refs');
    const updateSettingsRes = await fetch(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ settings: { referenceImagesDir: customRefDir } }),
    });
    expect(updateSettingsRes.status).toBe(200);
    const openRefsRes = await fetch(`${baseUrl}/api/system/open-references-folder`, {
      method: 'POST',
    });
    expect(openRefsRes.status).toBe(200);
    expect(await openRefsRes.json()).toEqual({ ok: true, path: customRefDir });
    expect(fs.existsSync(customRefDir)).toBe(true);
    expect(openFolderSpy).toHaveBeenCalledWith(customRefDir);

    const htmlRes = await fetch(`${baseUrl}/`);
    expect(htmlRes.status).toBe(200);
    expect(await htmlRes.text()).toContain('UMS App');

    const assetRes = await fetch(`${baseUrl}/assets/main.js`);
    expect(assetRes.status).toBe(200);
    expect(assetRes.headers.get('content-type')).toContain('javascript');
    expect(await assetRes.text()).toContain('console.log("ok")');

    const svgIconRes = await fetch(`${baseUrl}/favicon.svg`);
    expect(svgIconRes.status).toBe(200);
    expect(svgIconRes.headers.get('content-type')).toContain('image/svg+xml');

    const icoIconRes = await fetch(`${baseUrl}/app-icon.ico`);
    expect(icoIconRes.status).toBe(200);
    expect(icoIconRes.headers.get('content-type')).toContain('image/x-icon');

    const shutdownRes = await fetch(`${baseUrl}/api/system/shutdown`, { method: 'POST' });
    expect(shutdownRes.status).toBe(200);
    expect(await shutdownRes.json()).toEqual({ ok: true, shuttingDown: true });

    // Wait briefly for deferred server close & exit hook
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(teardownSpy).toHaveBeenCalledTimes(1);
    expect(exitSpy).toHaveBeenCalledWith(0);
    runningServers.pop();
  });
});
