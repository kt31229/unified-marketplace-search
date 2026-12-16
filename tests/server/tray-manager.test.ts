import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { shouldEnableTray, startWindowsTray } from '../../src/server/tray-manager.ts';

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

describe('shouldEnableTray', () => {
  it('enables tray only on win32 when not opted out or running under Vitest', () => {
    expect(shouldEnableTray({ argv: [], env: {}, platform: 'win32' })).toBe(true);
    expect(shouldEnableTray({ argv: [], env: {}, platform: 'darwin' })).toBe(false);
    expect(shouldEnableTray({ argv: [], env: {}, platform: 'linux' })).toBe(false);
    expect(shouldEnableTray({ argv: ['--no-tray'], env: {}, platform: 'win32' })).toBe(false);
    expect(shouldEnableTray({ argv: [], env: { UMS_NO_TRAY: '1' }, platform: 'win32' })).toBe(
      false,
    );
    expect(shouldEnableTray({ argv: [], env: { UMS_NO_TRAY: 'true' }, platform: 'win32' })).toBe(
      false,
    );
    expect(shouldEnableTray({ argv: [], env: { VITEST: 'true' }, platform: 'win32' })).toBe(false);
  });
});

describe('startWindowsTray', () => {
  it('returns a no-op handle when scripts/windows-tray.ps1 is missing', () => {
    const repoRoot = createTempDir('ums-tray-missing-');
    const spawnImpl = vi.fn();

    const handle = startWindowsTray({
      url: 'http://127.0.0.1:4173',
      port: 4173,
      dataDir: path.join(repoRoot, 'data'),
      repoRoot,
      parentPid: 1234,
      spawnImpl: spawnImpl as unknown as NonNullable<
        Parameters<typeof startWindowsTray>[0]
      >['spawnImpl'],
    });

    expect(spawnImpl).not.toHaveBeenCalled();
    expect(() => handle.stop()).not.toThrow();
  });

  it('spawns powershell.exe with expected WinForms tray args and writes stop-sentinel on stop()', () => {
    const repoRoot = createTempDir('ums-tray-repo-');
    const scriptsDir = path.join(repoRoot, 'scripts');
    fs.mkdirSync(scriptsDir, { recursive: true });
    const trayScript = path.join(scriptsDir, 'windows-tray.ps1');
    fs.writeFileSync(trayScript, '# tray placeholder');

    const unref = vi.fn();
    const spawnImpl = vi.fn(() => ({
      unref,
      once: vi.fn(),
      exitCode: null,
      killed: false,
    })) as unknown as NonNullable<Parameters<typeof startWindowsTray>[0]>['spawnImpl'];

    const stopDir = createTempDir('ums-tray-stop-');
    const stopFile = path.join(stopDir, 'stop-sentinel');

    const handle = startWindowsTray({
      url: 'http://127.0.0.1:4173',
      port: 4173,
      dataDir: 'C:\\Users\\test\\AppData\\Local\\unified-marketplace-search',
      repoRoot,
      parentPid: 4321,
      stopFile,
      spawnImpl,
    });

    expect(spawnImpl).toHaveBeenCalledTimes(1);
    const [exe, args, opts] = (spawnImpl as ReturnType<typeof vi.fn>).mock.calls[0] as [
      string,
      string[],
      Record<string, unknown>,
    ];
    expect(exe).toBe('powershell.exe');
    expect(args).toEqual([
      '-NoProfile',
      '-NonInteractive',
      '-WindowStyle',
      'Hidden',
      '-STA',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      trayScript,
      '-Url',
      'http://127.0.0.1:4173',
      '-ParentPid',
      '4321',
      '-NodeExe',
      process.execPath,
      '-TrayActionScript',
      path.join(repoRoot, 'dist', 'server', 'tray-action.js'),
      '-RepoRoot',
      repoRoot,
      '-DataDir',
      'C:\\Users\\test\\AppData\\Local\\unified-marketplace-search',
      '-Port',
      '4173',
      '-StopFile',
      stopFile,
    ]);
    expect(opts).toEqual({
      stdio: 'ignore',
      windowsHide: true,
    });
    expect(unref).toHaveBeenCalledTimes(1);

    expect(fs.existsSync(stopFile)).toBe(false);
    handle.stop();
    expect(fs.existsSync(stopFile)).toBe(true);
  });

  it('passes -IconPath when public/app-icon.ico exists and omits it otherwise', () => {
    const repoWithIcon = createTempDir('ums-tray-icon-');
    fs.mkdirSync(path.join(repoWithIcon, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(repoWithIcon, 'scripts', 'windows-tray.ps1'), '# tray placeholder');
    fs.mkdirSync(path.join(repoWithIcon, 'public'), { recursive: true });
    const iconPath = path.join(repoWithIcon, 'public', 'app-icon.ico');
    fs.writeFileSync(iconPath, 'ico');

    const repoWithoutIcon = createTempDir('ums-tray-no-icon-');
    fs.mkdirSync(path.join(repoWithoutIcon, 'scripts'), { recursive: true });
    fs.writeFileSync(
      path.join(repoWithoutIcon, 'scripts', 'windows-tray.ps1'),
      '# tray placeholder',
    );

    const spawnImpl = vi.fn(() => ({
      unref: vi.fn(),
      once: vi.fn(),
      exitCode: null,
      killed: false,
    })) as unknown as NonNullable<Parameters<typeof startWindowsTray>[0]>['spawnImpl'];

    startWindowsTray({
      url: 'http://127.0.0.1:4173',
      port: 4173,
      dataDir: path.join(repoWithIcon, 'data'),
      repoRoot: repoWithIcon,
      parentPid: 4321,
      spawnImpl,
    });

    const argsWithIcon = (spawnImpl as ReturnType<typeof vi.fn>).mock.calls[0]?.[1] as string[];
    expect(argsWithIcon).toContain('-IconPath');
    expect(argsWithIcon[argsWithIcon.indexOf('-IconPath') + 1]).toBe(iconPath);

    startWindowsTray({
      url: 'http://127.0.0.1:4173',
      port: 4173,
      dataDir: path.join(repoWithoutIcon, 'data'),
      repoRoot: repoWithoutIcon,
      parentPid: 4321,
      spawnImpl,
    });

    const argsWithoutIcon = (spawnImpl as ReturnType<typeof vi.fn>).mock.calls[1]?.[1] as string[];
    expect(argsWithoutIcon).not.toContain('-IconPath');
  });
});
