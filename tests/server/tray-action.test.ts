import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runTrayAction, stopServerProcess } from '../../src/server/tray-action.ts';

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('stopServerProcess', () => {
  it('sends POST /api/system/shutdown and resolves once process exits without forced kill', async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe('http://127.0.0.1:4173/api/system/shutdown');
      expect(init?.method).toBe('POST');
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    let checks = 0;
    const isProcessAlive = vi.fn(() => {
      checks++;
      return checks < 3;
    });
    const killProcess = vi.fn();
    const sleep = vi.fn(async () => {});

    await stopServerProcess({
      url: 'http://127.0.0.1:4173',
      pid: 9876,
      fetchImpl,
      isProcessAlive,
      killProcess,
      sleep,
      timeoutMs: 5000,
      pollIntervalMs: 50,
    });

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(isProcessAlive).toHaveBeenCalledWith(9876);
    expect(killProcess).not.toHaveBeenCalled();
  });

  it('falls back to killProcess when process stays alive past timeoutMs', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error('ECONNREFUSED');
    });
    const isProcessAlive = vi.fn(() => true);
    const killProcess = vi.fn();
    let now = 0;
    const clock = () => now;
    const sleep = vi.fn(async (ms: number) => {
      now += ms;
    });

    await stopServerProcess({
      url: 'http://127.0.0.1:4173',
      pid: 9876,
      fetchImpl,
      isProcessAlive,
      killProcess,
      sleep,
      clock,
      timeoutMs: 300,
      pollIntervalMs: 100,
    });

    expect(killProcess).toHaveBeenCalledWith(9876);
  });
});

describe('runTrayAction', () => {
  it('quit stops the server and does not build or relaunch', async () => {
    const dataDir = createTempDir('ums-action-quit-');
    const fetchImpl = vi.fn(async () => new Response('{}', { status: 200 }));
    const isProcessAlive = vi.fn(() => false);
    const runBuild = vi.fn();
    const spawnServer = vi.fn();
    const notifyFailure = vi.fn();

    const result = await runTrayAction('quit', {
      url: 'http://127.0.0.1:4173',
      pid: 1111,
      repoRoot: dataDir,
      dataDir,
      fetchImpl,
      isProcessAlive,
      runBuild,
      spawnServer,
      notifyFailure,
    });

    expect(result).toEqual({ ok: true, action: 'quit' });
    expect(runBuild).not.toHaveBeenCalled();
    expect(spawnServer).not.toHaveBeenCalled();
    expect(notifyFailure).not.toHaveBeenCalled();
  });

  it('restart stops the server, spawns dist/server/index.js --no-open, and waits for /api/health', async () => {
    const repoRoot = createTempDir('ums-action-restart-');
    let healthCalls = 0;
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const target = String(input);
      if (target.endsWith('/api/system/shutdown')) {
        return new Response('{}', { status: 200 });
      }
      healthCalls++;
      if (healthCalls < 2) {
        throw new Error('ECONNREFUSED');
      }
      return new Response(JSON.stringify({ ok: true, bindHost: '127.0.0.1' }), { status: 200 });
    });
    const isProcessAlive = vi.fn(() => false);
    const unref = vi.fn();
    const spawnServer = vi.fn(() => ({ pid: 2222, unref }));
    const runBuild = vi.fn();
    const notifyFailure = vi.fn();
    const sleep = vi.fn(async () => {});

    const result = await runTrayAction('restart', {
      url: 'http://127.0.0.1:4173',
      pid: 1111,
      repoRoot,
      dataDir: path.join(repoRoot, 'data'),
      fetchImpl,
      isProcessAlive,
      runBuild,
      spawnServer,
      notifyFailure,
      sleep,
    });

    expect(result).toEqual({ ok: true, action: 'restart' });
    expect(runBuild).not.toHaveBeenCalled();
    expect(spawnServer).toHaveBeenCalledWith(
      path.join(repoRoot, 'dist', 'server', 'index.js'),
      ['--no-open'],
      expect.objectContaining({ cwd: repoRoot }),
    );
    expect(unref).toHaveBeenCalledTimes(1);
    expect(notifyFailure).not.toHaveBeenCalled();
  });

  it('rebuild stops server, builds, and relaunches silently on success', async () => {
    const repoRoot = createTempDir('ums-action-rebuild-ok-');
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith('/api/system/shutdown')) {
        return new Response('{}', { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true, bindHost: '127.0.0.1' }), { status: 200 });
    });
    const isProcessAlive = vi.fn(() => false);
    const runBuild = vi.fn(async () => ({ exitCode: 0, output: 'built ok' }));
    const unref = vi.fn();
    const spawnServer = vi.fn(() => ({ pid: 3333, unref }));
    const notifyFailure = vi.fn();

    const result = await runTrayAction('rebuild', {
      url: 'http://127.0.0.1:4173',
      pid: 1111,
      repoRoot,
      dataDir: path.join(repoRoot, 'data'),
      fetchImpl,
      isProcessAlive,
      runBuild,
      spawnServer,
      notifyFailure,
    });

    expect(result).toEqual({ ok: true, action: 'rebuild' });
    expect(runBuild).toHaveBeenCalledWith(repoRoot);
    expect(spawnServer).toHaveBeenCalledTimes(1);
    expect(notifyFailure).not.toHaveBeenCalled();
  });

  it('rebuild logs output, notifies on failure, and leaves server stopped when build fails', async () => {
    const repoRoot = createTempDir('ums-action-rebuild-fail-');
    const dataDir = path.join(repoRoot, 'data');
    const fetchImpl = vi.fn(async () => new Response('{}', { status: 200 }));
    const isProcessAlive = vi.fn(() => false);
    const runBuild = vi.fn(async () => ({
      exitCode: 1,
      output: 'TS2322: Type string is not assignable to type number.',
    }));
    const spawnServer = vi.fn();
    const notifyFailure = vi.fn();

    const result = await runTrayAction('rebuild', {
      url: 'http://127.0.0.1:4173',
      pid: 1111,
      repoRoot,
      dataDir,
      fetchImpl,
      isProcessAlive,
      runBuild,
      spawnServer,
      notifyFailure,
    });

    const expectedLogPath = path.join(dataDir, 'logs', 'last-rebuild-error.log');
    expect(result).toEqual({
      ok: false,
      action: 'rebuild',
      error: expect.stringMatching(/build failed/i),
      logPath: expectedLogPath,
    });
    expect(spawnServer).not.toHaveBeenCalled();
    expect(fs.existsSync(expectedLogPath)).toBe(true);
    expect(fs.readFileSync(expectedLogPath, 'utf8')).toContain('TS2322');
    expect(notifyFailure).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Unified Marketplace Search — Rebuild Failed',
        logPath: expectedLogPath,
      }),
    );
  });
});
