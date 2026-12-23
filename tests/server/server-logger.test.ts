import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createServerLogger,
  installConsoleLogTee,
  redactLogSecrets,
} from '../../src/server/server-logger.ts';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ums-server-logger-'));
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

describe('server-logger', () => {
  it('redacts Bearer/Basic tokens, cookies, and client_secret values', () => {
    const input =
      'Authorization: Bearer abc.def.ghi client_secret=super-secret {"clientSecret":"json-secret","cookie":"c_user=123"} Basic dXNlcjpwYXNz set-cookie=sid=xyz';
    const redacted = redactLogSecrets(input);

    expect(redacted).not.toContain('abc.def.ghi');
    expect(redacted).not.toContain('super-secret');
    expect(redacted).not.toContain('json-secret');
    expect(redacted).not.toContain('c_user=123');
    expect(redacted).not.toContain('dXNlcjpwYXNz');
    expect(redacted).not.toContain('sid=xyz');
    expect(redacted).toContain('Bearer <REDACTED>');
    expect(redacted).toContain('Basic <REDACTED>');
    expect(redacted).toContain('client_secret=<REDACTED>');
    expect(redacted).toContain('"clientSecret":"<REDACTED>"');
    expect(redacted).toContain('"cookie":"<REDACTED>"');
    expect(redacted).toContain('set-cookie=<REDACTED>');
  });

  it('writes single-line timestamped entries and rotates at maxBytes', () => {
    const dir = createTempDir();
    const logPath = path.join(dir, 'logs', 'server.log');
    const logger = createServerLogger(logPath, {
      maxBytes: 120,
      clock: () => Date.UTC(2026, 11, 22, 12, 0, 0),
    });

    logger.log('info', 'browser', 'line one\nline two client_secret=secret123');
    expect(fs.existsSync(logPath)).toBe(true);
    const first = fs.readFileSync(logPath, 'utf8');
    expect(first).toBe(
      '[2026-12-22T12:00:00.000Z] [INFO] [browser] line one \\n line two client_secret=<REDACTED>\n',
    );

    logger.log('warn', 'browser', 'second entry that exceeds 120 bytes total');
    expect(fs.existsSync(`${logPath}.1`)).toBe(false);

    logger.log('error', 'api', 'third entry triggers rotation');
    expect(fs.existsSync(`${logPath}.1`)).toBe(true);
    expect(fs.readFileSync(logPath, 'utf8')).toContain(
      '[ERROR] [api] third entry triggers rotation',
    );
    expect(fs.readFileSync(`${logPath}.1`, 'utf8')).toContain('second entry');
  });

  it('tees console.log/warn/error to the log file and restores originals cleanly', () => {
    const dir = createTempDir();
    const logPath = path.join(dir, 'server.log');
    const logger = createServerLogger(logPath);

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const restore = installConsoleLogTee(logger);
    try {
      console.log('hello %s', 'world');
      console.warn('careful Bearer tok123');
      console.error('boom');
    } finally {
      restore();
    }

    expect(logSpy).toHaveBeenCalledWith('hello %s', 'world');
    expect(warnSpy).toHaveBeenCalledWith('careful Bearer tok123');
    expect(errorSpy).toHaveBeenCalledWith('boom');

    console.log('after restore');
    const contents = fs.readFileSync(logPath, 'utf8');
    expect(contents).toContain('[INFO] [console] hello world');
    expect(contents).toContain('[WARN] [console] careful Bearer <REDACTED>');
    expect(contents).toContain('[ERROR] [console] boom');
    expect(contents).not.toContain('after restore');

    logSpy.mockRestore();
    warnSpy.mockRestore();
    errorSpy.mockRestore();
  });
});
