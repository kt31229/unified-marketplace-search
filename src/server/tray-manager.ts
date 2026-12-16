import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface ShouldEnableTrayOptions {
  argv?: string[];
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}

/**
 * Returns true only for interactive Windows production server launches
 * when not opted out via `--no-tray`, `UMS_NO_TRAY`, or Vitest.
 */
export function shouldEnableTray(options: ShouldEnableTrayOptions = {}): boolean {
  const argv = options.argv ?? process.argv.slice(2);
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;

  if (platform !== 'win32') {
    return false;
  }
  if (argv.includes('--no-tray')) {
    return false;
  }
  if (env.UMS_NO_TRAY === '1' || env.UMS_NO_TRAY === 'true') {
    return false;
  }
  if (env.VITEST === 'true') {
    return false;
  }
  return true;
}

export interface TrayHandle {
  stop: () => void;
}

export interface StartWindowsTrayOptions {
  url: string;
  port: number;
  dataDir: string;
  repoRoot?: string;
  parentPid?: number;
  nodeExe?: string;
  stopFile?: string;
  spawnImpl?: typeof spawn;
}

export function resolveTrayIconPath(repoRoot: string): string | null {
  const iconPath = path.join(repoRoot, 'public', 'app-icon.ico');
  return fs.existsSync(iconPath) ? iconPath : null;
}

export function buildPowerShellTrayArgs(
  trayScriptPath: string,
  extraArgs: string[],
  iconPath?: string | null,
): string[] {
  const args = [
    '-NoProfile',
    '-NonInteractive',
    '-WindowStyle',
    'Hidden',
    '-STA',
    '-ExecutionPolicy',
    'Bypass',
    '-File',
    trayScriptPath,
    ...extraArgs,
  ];
  if (iconPath) {
    args.push('-IconPath', iconPath);
  }
  return args;
}

/**
 * Spawns the hidden Windows PowerShell WinForms NotifyIcon host bound to the server's lifetime.
 */
export function startWindowsTray(options: StartWindowsTrayOptions): TrayHandle {
  const repoRoot = path.resolve(options.repoRoot ?? process.cwd());
  const trayScriptPath = path.join(repoRoot, 'scripts', 'windows-tray.ps1');
  if (!fs.existsSync(trayScriptPath)) {
    return { stop: () => {} };
  }

  const parentPid = options.parentPid ?? process.pid;
  const nodeExe = options.nodeExe ?? process.execPath;
  const trayActionScriptPath = path.join(repoRoot, 'dist', 'server', 'tray-action.js');
  const iconPath = resolveTrayIconPath(repoRoot);
  const stopFile =
    options.stopFile ??
    path.join(os.tmpdir(), `ums-tray-stop-${parentPid}-${crypto.randomUUID()}.flag`);
  const spawnImpl = options.spawnImpl ?? spawn;

  const args = buildPowerShellTrayArgs(
    trayScriptPath,
    [
      '-Url',
      options.url,
      '-ParentPid',
      String(parentPid),
      '-NodeExe',
      nodeExe,
      '-TrayActionScript',
      trayActionScriptPath,
      '-RepoRoot',
      repoRoot,
      '-DataDir',
      options.dataDir,
      '-Port',
      String(options.port),
      '-StopFile',
      stopFile,
    ],
    iconPath,
  );

  const child = spawnImpl('powershell.exe', args, {
    stdio: 'ignore',
    windowsHide: true,
  });
  let exited = false;
  child.once?.('exit', () => {
    exited = true;
  });
  child.unref();

  let stopped = false;
  return {
    stop: () => {
      if (stopped || exited || child.exitCode !== null || child.killed) {
        return;
      }
      stopped = true;
      try {
        fs.mkdirSync(path.dirname(stopFile), { recursive: true });
        fs.writeFileSync(stopFile, 'stop', 'utf8');
      } catch {
        // Best-effort sentinel write; the tray's parent-PID watchdog also exits on server exit.
      }
    },
  };
}
