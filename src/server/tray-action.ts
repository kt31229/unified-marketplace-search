import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { FetchLike } from './adapters/types.ts';
import { checkUmsHealth } from './launch-helpers.ts';
import { resolveDataDir } from './paths.ts';
import { buildPowerShellTrayArgs, resolveTrayIconPath } from './tray-manager.ts';

export type TrayActionName = 'quit' | 'restart' | 'rebuild';

export interface StopServerProcessOptions {
  url: string;
  pid: number;
  fetchImpl?: FetchLike;
  isProcessAlive?: (pid: number) => boolean;
  killProcess?: (pid: number) => void;
  sleep?: (ms: number) => Promise<void>;
  clock?: () => number;
  timeoutMs?: number;
  pollIntervalMs?: number;
}

export function defaultIsProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function defaultKillProcess(
  pid: number,
  platform: NodeJS.Platform = process.platform,
): void {
  if (!Number.isInteger(pid) || pid <= 0) {
    return;
  }
  if (platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
    });
  }
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // Process already terminated.
  }
}

/**
 * Gracefully shuts down the running server via POST /api/system/shutdown and polls until exit,
 * falling back to forced termination if the process does not exit within timeoutMs.
 */
export async function stopServerProcess(options: StopServerProcessOptions): Promise<void> {
  const fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
  const isProcessAlive = options.isProcessAlive ?? defaultIsProcessAlive;
  const killProcess = options.killProcess ?? ((pid: number) => defaultKillProcess(pid));
  const sleep =
    options.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  const clock = options.clock ?? (() => Date.now());
  const timeoutMs = options.timeoutMs ?? 10_000;
  const pollIntervalMs = options.pollIntervalMs ?? 150;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3_000);
  try {
    await fetchImpl(`${options.url}/api/system/shutdown`, {
      method: 'POST',
      signal: controller.signal,
    });
  } catch {
    // Server may already be closing or unreachable; fall through to PID polling.
  } finally {
    clearTimeout(timer);
  }

  const deadline = clock() + timeoutMs;
  while (isProcessAlive(options.pid)) {
    if (clock() >= deadline) {
      killProcess(options.pid);
      return;
    }
    await sleep(pollIntervalMs);
  }
}

export interface BuildResult {
  exitCode: number;
  output: string;
}

export interface SpawnedHandle {
  pid?: number;
  unref?: () => void;
}

export interface TrayFailureNotification {
  title: string;
  message: string;
  logPath?: string;
}

export interface RunTrayActionOptions {
  url: string;
  pid: number;
  repoRoot: string;
  dataDir: string;
  fetchImpl?: FetchLike;
  isProcessAlive?: (pid: number) => boolean;
  killProcess?: (pid: number) => void;
  runBuild?: (repoRoot: string) => Promise<BuildResult>;
  spawnServer?: (serverEntryPath: string, args: string[], opts: { cwd: string }) => SpawnedHandle;
  notifyFailure?: (notification: TrayFailureNotification) => void;
  sleep?: (ms: number) => Promise<void>;
  clock?: () => number;
  shutdownTimeoutMs?: number;
  readyTimeoutMs?: number;
  pollIntervalMs?: number;
}

export interface RunTrayActionResult {
  ok: boolean;
  action: TrayActionName;
  error?: string;
  logPath?: string;
}

function defaultRunBuild(repoRoot: string): Promise<BuildResult> {
  return new Promise<BuildResult>((resolve) => {
    const isWin = process.platform === 'win32';
    const child = spawn(isWin ? 'npm.cmd' : 'npm', ['run', 'build'], {
      cwd: repoRoot,
      shell: isWin,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const chunks: string[] = [];
    child.stdout?.on('data', (chunk: Buffer | string) => chunks.push(String(chunk)));
    child.stderr?.on('data', (chunk: Buffer | string) => chunks.push(String(chunk)));
    child.on('error', (err) => {
      chunks.push(err instanceof Error ? err.message : String(err));
      resolve({ exitCode: 1, output: chunks.join('') });
    });
    child.on('close', (code) => {
      resolve({ exitCode: code ?? 1, output: chunks.join('') });
    });
  });
}

function defaultSpawnServer(
  serverEntryPath: string,
  args: string[],
  opts: { cwd: string },
): SpawnedHandle {
  const child = spawn(process.execPath, [serverEntryPath, ...args], {
    cwd: opts.cwd,
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: process.env,
  });
  return {
    pid: child.pid,
    unref: () => child.unref(),
  };
}

function defaultNotifyFailure(repoRoot: string, notification: TrayFailureNotification): void {
  if (process.platform !== 'win32') {
    return;
  }
  const trayScriptPath = path.join(repoRoot, 'scripts', 'windows-tray.ps1');
  if (!fs.existsSync(trayScriptPath)) {
    return;
  }

  const extraArgs = [
    '-NotifyOnly',
    '-NotifyTitle',
    notification.title,
    '-NotifyMessage',
    notification.message,
  ];
  if (notification.logPath) {
    extraArgs.push('-LogFile', notification.logPath);
  }
  const args = buildPowerShellTrayArgs(trayScriptPath, extraArgs, resolveTrayIconPath(repoRoot));

  const child = spawn('powershell.exe', args, {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  child.unref();
}

function writeErrorLog(dataDir: string, fileName: string, content: string): string {
  const logsDir = path.join(dataDir, 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  const logPath = path.join(logsDir, fileName);
  fs.writeFileSync(logPath, content, 'utf8');
  return logPath;
}

async function waitForServerHealth(
  url: string,
  fetchImpl: FetchLike,
  sleep: (ms: number) => Promise<void>,
  clock: () => number,
  readyTimeoutMs: number,
  pollIntervalMs: number,
): Promise<boolean> {
  const deadline = clock() + readyTimeoutMs;
  while (clock() <= deadline) {
    if (await checkUmsHealth(url, fetchImpl, 1_500)) {
      return true;
    }
    await sleep(pollIntervalMs);
  }
  return false;
}

/**
 * Executes a detached tray lifecycle action (`quit`, `restart`, or `rebuild`).
 */
export async function runTrayAction(
  action: TrayActionName,
  options: RunTrayActionOptions,
): Promise<RunTrayActionResult> {
  const fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
  const sleep =
    options.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  const clock = options.clock ?? (() => Date.now());
  const pollIntervalMs = options.pollIntervalMs ?? 150;
  const readyTimeoutMs = options.readyTimeoutMs ?? 15_000;
  const notifyFailure = options.notifyFailure ?? ((n) => defaultNotifyFailure(options.repoRoot, n));

  await stopServerProcess({
    url: options.url,
    pid: options.pid,
    fetchImpl,
    isProcessAlive: options.isProcessAlive,
    killProcess: options.killProcess,
    sleep,
    clock,
    timeoutMs: options.shutdownTimeoutMs,
    pollIntervalMs,
  });

  if (action === 'quit') {
    return { ok: true, action };
  }

  if (action === 'rebuild') {
    const runBuild = options.runBuild ?? defaultRunBuild;
    const buildResult = await runBuild(options.repoRoot);
    if (buildResult.exitCode !== 0) {
      const logPath = writeErrorLog(
        options.dataDir,
        'last-rebuild-error.log',
        buildResult.output || `Build failed with exit code ${buildResult.exitCode}.`,
      );
      const error = `Build failed with exit code ${buildResult.exitCode}.`;
      notifyFailure({
        title: 'Unified Marketplace Search — Rebuild Failed',
        message: `${error} Click to open log: ${logPath}`,
        logPath,
      });
      return { ok: false, action, error, logPath };
    }
  }

  const spawnServer = options.spawnServer ?? defaultSpawnServer;
  const serverEntryPath = path.join(options.repoRoot, 'dist', 'server', 'index.js');
  const spawned = spawnServer(serverEntryPath, ['--no-open'], { cwd: options.repoRoot });
  spawned.unref?.();

  const healthy = await waitForServerHealth(
    options.url,
    fetchImpl,
    sleep,
    clock,
    readyTimeoutMs,
    pollIntervalMs,
  );
  if (!healthy) {
    const error = `Server failed to become ready at ${options.url}/api/health after ${action}.`;
    const logPath = writeErrorLog(options.dataDir, `last-${action}-error.log`, error);
    notifyFailure({
      title: `Unified Marketplace Search — ${action === 'rebuild' ? 'Rebuild' : 'Restart'} Failed`,
      message: error,
      logPath,
    });
    return { ok: false, action, error, logPath };
  }

  return { ok: true, action };
}

function parseCliArgs(argv: string[]): { action: TrayActionName; options: RunTrayActionOptions } {
  const [rawAction, ...rest] = argv;
  if (rawAction !== 'quit' && rawAction !== 'restart' && rawAction !== 'rebuild') {
    throw new Error(
      `Invalid tray action "${rawAction ?? ''}". Expected quit, restart, or rebuild.`,
    );
  }

  const flags = new Map<string, string>();
  for (let i = 0; i < rest.length; i += 2) {
    const key = rest[i];
    const value = rest[i + 1];
    if (key?.startsWith('--') && value !== undefined) {
      flags.set(key.slice(2), value);
    }
  }

  const url = flags.get('url') ?? 'http://127.0.0.1:4173';
  const pid = Number(flags.get('pid') ?? '0');
  const repoRoot = flags.get('repo-root') ?? process.cwd();
  const dataDir = flags.get('data-dir') || resolveDataDir();

  return {
    action: rawAction,
    options: { url, pid, repoRoot, dataDir },
  };
}

const isMainModule =
  typeof process.argv[1] === 'string' &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMainModule) {
  try {
    const { action, options } = parseCliArgs(process.argv.slice(2));
    runTrayAction(action, options)
      .then((res) => {
        process.exit(res.ok ? 0 : 1);
      })
      .catch((err) => {
        console.error(err instanceof Error ? err.message : String(err));
        process.exit(1);
      });
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
