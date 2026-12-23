import fs from 'node:fs';
import path from 'node:path';
import { format } from 'node:util';

export const DEFAULT_SERVER_LOG_MAX_BYTES = 1_048_576;

export type ServerLogLevel = 'info' | 'warn' | 'error';

export interface ServerLogger {
  readonly logPath: string;
  log: (level: ServerLogLevel, scope: string, message: string) => void;
}

export interface CreateServerLoggerOptions {
  maxBytes?: number;
  clock?: () => number;
}

const AUTH_SCHEME_RE = /\b(Bearer|Basic)\s+[^\s"',;}\]]+/gi;
const JSON_SECRET_RE =
  /("(?:client_secret|clientSecret|cookie|set-cookie|authorization)"\s*:\s*")([^"]*)(")/gi;
const KV_SECRET_RE =
  /\b(client_secret|clientSecret|cookie|set-cookie|authorization)\s*=\s*([^\s&,;}\]]+)/gi;

/**
 * Redacts common authentication tokens, cookies, and eBay client secrets before writing to disk.
 */
export function redactLogSecrets(message: string): string {
  return message
    .replace(AUTH_SCHEME_RE, '$1 <REDACTED>')
    .replace(JSON_SECRET_RE, '$1<REDACTED>$3')
    .replace(KV_SECRET_RE, '$1=<REDACTED>');
}

function normalizeLogMessage(message: string): string {
  return redactLogSecrets(message).replace(/\r?\n/g, ' \\n ');
}

function rotateLogIfNeeded(logPath: string, maxBytes: number): void {
  if (maxBytes <= 0) {
    return;
  }
  const stat = fs.statSync(logPath, { throwIfNoEntry: false });
  if (!stat || stat.size < maxBytes) {
    return;
  }
  const backupPath = `${logPath}.1`;
  fs.rmSync(backupPath, { force: true });
  fs.renameSync(logPath, backupPath);
}

/**
 * Creates a size-capped, secret-redacting file logger that never throws on filesystem errors.
 */
export function createServerLogger(
  logPath: string,
  options: CreateServerLoggerOptions = {},
): ServerLogger {
  const maxBytes = options.maxBytes ?? DEFAULT_SERVER_LOG_MAX_BYTES;
  const clock = options.clock ?? (() => Date.now());

  return {
    logPath,
    log(level: ServerLogLevel, scope: string, message: string): void {
      try {
        fs.mkdirSync(path.dirname(logPath), { recursive: true });
        rotateLogIfNeeded(logPath, maxBytes);
        const line = `[${new Date(clock()).toISOString()}] [${level.toUpperCase()}] [${scope}] ${normalizeLogMessage(message)}\n`;
        fs.appendFileSync(logPath, line, 'utf8');
      } catch {
        // Logging must never crash or disrupt server requests.
      }
    },
  };
}

/**
 * Mirrors console.log/warn/error output to the provided ServerLogger and returns a restore function.
 */
export function installConsoleLogTee(logger: ServerLogger): () => void {
  const origLog = console.log;
  const origWarn = console.warn;
  const origError = console.error;

  const mirror = (level: ServerLogLevel, args: unknown[]) => {
    logger.log(level, 'console', format(...args));
  };

  console.log = (...args: unknown[]) => {
    mirror('info', args);
    origLog(...args);
  };
  console.warn = (...args: unknown[]) => {
    mirror('warn', args);
    origWarn(...args);
  };
  console.error = (...args: unknown[]) => {
    mirror('error', args);
    origError(...args);
  };

  let restored = false;
  return () => {
    if (restored) {
      return;
    }
    restored = true;
    console.log = origLog;
    console.warn = origWarn;
    console.error = origError;
  };
}
