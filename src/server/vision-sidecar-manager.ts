import { type ChildProcess, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import type { VisionSidecarStatus, VisualIndexSummary } from '../shared/index.ts';
import type { ClockFn, FetchLike } from './adapters/types.ts';
import type { TimerScheduler } from './browser-session-manager.ts';
import { getVisionHfCacheDir, getVisionTorchCacheDir, getVisionVenvPythonPath } from './paths.ts';

export const DEFAULT_SIDECAR_IDLE_TIMEOUT_MINUTES = 15;
const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;
const DEFAULT_HEALTH_TIMEOUT_MS = 5_000;
const DEFAULT_STARTUP_TIMEOUT_MS = 60_000;

export interface VisionSidecarRawHealth {
  status: string;
  device?: string | null;
  gpuName?: string | null;
  cudaAvailable?: boolean;
  modelsLoaded?: boolean;
  indexImageCount?: number;
  indexTargetCount?: number;
  pipelineVersion?: string | null;
  errorMessage?: string | null;
}

export interface VisionSidecarEmbedding {
  patchFeatures: number[][];
  labHist: number[];
  stage2PayloadBase64?: string | null;
}

export interface VisionSidecarScorePhotoInput {
  photoIndex: number;
  photoUrl: string;
  imageBase64?: string;
  embedding?: VisionSidecarEmbedding;
}

export interface VisionSidecarScoreListingInput {
  listingKey: string;
  photos: VisionSidecarScorePhotoInput[];
}

export interface VisionSidecarScoreRequest {
  referenceDir: string;
  activeTargetIds?: string[] | null;
  returnEmbeddings?: boolean;
  listings: VisionSidecarScoreListingInput[];
}

export interface VisionSidecarScoreMatch {
  score: number;
  patchScore: number;
  colorScore: number;
  localScore?: number | null;
  localMatcher?: string | null;
  localMatchCount?: number | null;
  targetId: string;
  targetName: string;
  referenceImageId: string;
  referenceImageRelativePath: string;
  matchedPhotoUrl: string;
  matchedPhotoIndex: number;
}

export interface VisionSidecarScoreResponse {
  results: Record<string, VisionSidecarScoreMatch | null>;
  embeddings?: Record<string, VisionSidecarEmbedding>;
}

export interface VisionSidecarIndexResponse extends VisualIndexSummary {
  targets: Array<{
    id: string;
    name: string;
    imageCount: number;
    swatchCount: number;
    images: Array<{
      id: string;
      relativePath: string;
      isSwatch: boolean;
      masked: boolean;
      sha256: string;
    }>;
  }>;
}

export interface VisionSidecarProcessHandle {
  health(signal?: AbortSignal): Promise<VisionSidecarRawHealth>;
  indexReferences(
    req: { referenceDir: string; forceRebuild?: boolean },
    signal?: AbortSignal,
  ): Promise<VisionSidecarIndexResponse>;
  scoreBatch(
    req: VisionSidecarScoreRequest,
    signal?: AbortSignal,
  ): Promise<VisionSidecarScoreResponse>;
  stop(): Promise<void>;
  onExit?(listener: (err?: Error) => void): void;
}

export interface VisionSidecarTransport {
  isInstalled(dataDir: string): boolean;
  start(options: { dataDir: string; signal?: AbortSignal }): Promise<VisionSidecarProcessHandle>;
}

export interface LoopbackSidecarHandleOptions {
  fetchImpl?: FetchLike;
  requestTimeoutMs?: number;
  healthTimeoutMs?: number;
  onStop?: () => Promise<void> | void;
  onExit?: (listener: (err?: Error) => void) => void;
  getStderrTail?: () => string;
}

function combineSignals(
  timeoutMs: number,
  externalSignal?: AbortSignal,
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const timer = globalThis.setTimeout(() => {
    controller.abort(new Error(`Vision sidecar request timed out after ${timeoutMs}ms`));
  }, timeoutMs);

  const onExternalAbort = () => {
    controller.abort(externalSignal?.reason ?? new DOMException('Aborted', 'AbortError'));
  };

  if (externalSignal) {
    if (externalSignal.aborted) {
      onExternalAbort();
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  return {
    signal: controller.signal,
    cleanup: () => {
      globalThis.clearTimeout(timer);
      externalSignal?.removeEventListener('abort', onExternalAbort);
    },
  };
}

function extractErrorDetail(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) {
    return '';
  }
  try {
    const parsed = JSON.parse(trimmed) as { detail?: unknown };
    if (typeof parsed.detail === 'string' && parsed.detail.trim()) {
      return parsed.detail.trim();
    }
  } catch {
    // Not JSON; fall back to raw response text.
  }
  return trimmed;
}

async function fetchLoopbackJson<T>(
  fetchImpl: FetchLike,
  url: string,
  init: RequestInit,
  timeoutMs: number,
  externalSignal?: AbortSignal,
  getStderrTail?: () => string,
): Promise<T> {
  const { signal, cleanup } = combineSignals(timeoutMs, externalSignal);
  try {
    const res = await fetchImpl(url, { ...init, signal });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      const detail = extractErrorDetail(text);
      let stderrSuffix = '';
      if (res.status >= 500 && getStderrTail) {
        const tail = getStderrTail().trim();
        if (tail) {
          console.error(`[vision-sidecar] stderr tail:\n${tail}`);
          const lastLine = tail
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter(Boolean)
            .at(-1);
          if (lastLine) {
            stderrSuffix = ` | stderr: ${lastLine.slice(0, 200)}`;
          }
        }
      }
      throw new Error(
        `Vision sidecar HTTP ${res.status}${detail ? `: ${detail.slice(0, 200)}` : ''}${stderrSuffix}`,
      );
    }
    return (await res.json()) as T;
  } finally {
    cleanup();
  }
}

/**
 * Creates a VisionSidecarProcessHandle communicating with a 127.0.0.1 HTTP sidecar.
 */
export function createLoopbackSidecarHandle(
  baseUrl: string,
  options: LoopbackSidecarHandleOptions = {},
): VisionSidecarProcessHandle {
  const normalizedBase = baseUrl.replace(/\/+$/, '');
  const fetchImpl: FetchLike =
    options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const healthTimeoutMs =
    options.healthTimeoutMs ?? Math.min(requestTimeoutMs, DEFAULT_HEALTH_TIMEOUT_MS);

  return {
    health(signal) {
      return fetchLoopbackJson<VisionSidecarRawHealth>(
        fetchImpl,
        `${normalizedBase}/health`,
        { method: 'GET' },
        healthTimeoutMs,
        signal,
        options.getStderrTail,
      );
    },
    indexReferences(req, signal) {
      return fetchLoopbackJson<VisionSidecarIndexResponse>(
        fetchImpl,
        `${normalizedBase}/index`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            referenceDir: req.referenceDir,
            forceRebuild: Boolean(req.forceRebuild),
          }),
        },
        requestTimeoutMs,
        signal,
        options.getStderrTail,
      );
    },
    scoreBatch(req, signal) {
      return fetchLoopbackJson<VisionSidecarScoreResponse>(
        fetchImpl,
        `${normalizedBase}/score`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(req),
        },
        requestTimeoutMs,
        signal,
        options.getStderrTail,
      );
    },
    async stop() {
      try {
        await fetchLoopbackJson<{ ok: boolean }>(
          fetchImpl,
          `${normalizedBase}/shutdown`,
          { method: 'POST' },
          Math.min(requestTimeoutMs, 2_000),
        );
      } catch {
        // Sidecar may already be exiting or unreachable; onStop handles process cleanup.
      }
      if (options.onStop) {
        await options.onStop();
      }
    },
    onExit: options.onExit,
  };
}

function allocateLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close(() => reject(new Error('Failed to allocate loopback port for vision sidecar')));
        return;
      }
      const { port } = addr;
      srv.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

async function waitForChildExit(child: ChildProcess, timeoutMs: number): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  await new Promise<void>((resolve) => {
    const timer = globalThis.setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore kill failures on already-dead process
      }
      resolve();
    }, timeoutMs);
    child.once('exit', () => {
      globalThis.clearTimeout(timer);
      resolve();
    });
  });
}

/**
 * Default transport spawning the local Python 3.12 + PyTorch CUDA sidecar on 127.0.0.1.
 */
export function createDefaultVisionSidecarTransport(): VisionSidecarTransport {
  return {
    isInstalled(dataDir: string): boolean {
      return fs.existsSync(getVisionVenvPythonPath(dataDir));
    },

    async start({ dataDir, signal }): Promise<VisionSidecarProcessHandle> {
      const pythonPath = getVisionVenvPythonPath(dataDir);
      if (!fs.existsSync(pythonPath)) {
        throw new Error(`Vision sidecar Python executable not found at ${pythonPath}`);
      }

      const port = await allocateLoopbackPort();
      const baseUrl = `http://127.0.0.1:${port}`;
      const hfCacheDir = getVisionHfCacheDir(dataDir);
      const torchCacheDir = getVisionTorchCacheDir(dataDir);
      fs.mkdirSync(hfCacheDir, { recursive: true });
      fs.mkdirSync(torchCacheDir, { recursive: true });

      const child = spawn(
        pythonPath,
        [
          '-m',
          'vision_sidecar.app',
          '--host',
          '127.0.0.1',
          '--port',
          String(port),
          '--data-dir',
          dataDir,
        ],
        {
          env: {
            ...process.env,
            HF_HOME: hfCacheDir,
            TORCH_HOME: torchCacheDir,
            UMS_ALLOW_SELF_SIGTERM: '1',
          },
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        },
      );

      let stderrTail = '';
      child.stderr?.on('data', (chunk: Buffer) => {
        stderrTail = (stderrTail + chunk.toString('utf8')).slice(-1000);
      });

      const exitListeners = new Set<(err?: Error) => void>();
      let exited = false;
      let exitError: Error | undefined;

      child.once('error', (err) => {
        exited = true;
        exitError = err;
        for (const listener of exitListeners) listener(err);
      });

      child.once('exit', (code, sig) => {
        exited = true;
        if (code !== 0 && code !== null) {
          exitError = new Error(
            `Vision sidecar exited with code ${code}${stderrTail ? `: ${stderrTail.trim()}` : ''}`,
          );
        } else if (sig) {
          exitError = new Error(`Vision sidecar terminated by signal ${sig}`);
        }
        for (const listener of exitListeners) listener(exitError);
      });

      const handle = createLoopbackSidecarHandle(baseUrl, {
        onStop: async () => {
          await waitForChildExit(child, 3_000);
        },
        onExit: (listener) => {
          exitListeners.add(listener);
        },
        getStderrTail: () => stderrTail,
      });

      const deadline = Date.now() + DEFAULT_STARTUP_TIMEOUT_MS;
      while (Date.now() < deadline) {
        if (signal?.aborted) {
          await handle.stop();
          throw signal.reason ?? new DOMException('Aborted', 'AbortError');
        }
        if (exited) {
          throw exitError ?? new Error('Vision sidecar exited before becoming ready');
        }
        try {
          await handle.health(signal);
          return handle;
        } catch {
          await new Promise((r) => globalThis.setTimeout(r, 200));
        }
      }

      await handle.stop();
      throw new Error('Timed out waiting for vision sidecar to become ready');
    },
  };
}

export interface VisionSidecarManagerOptions {
  dataDir: string;
  getIdleTimeoutMinutes: () => number;
  idleTimeoutMs?: number;
  transport?: VisionSidecarTransport;
  clock?: ClockFn;
  timers?: TimerScheduler;
}

export interface VisionSidecarIndexOperationResult {
  ok: boolean;
  status: VisionSidecarStatus;
  result: VisualIndexSummary | null;
}

export interface VisionSidecarScoreOperationResult {
  ok: boolean;
  status: VisionSidecarStatus;
  response: VisionSidecarScoreResponse | null;
}

/**
 * Manages lazy startup, configurable idle VRAM unloading, clean shutdown,
 * and fail-soft isolation for the local Python + PyTorch CUDA vision sidecar.
 */
export class VisionSidecarManager {
  private readonly dataDir: string;
  private readonly getIdleTimeoutMinutes: () => number;
  private readonly idleTimeoutMsOverride?: number;
  private readonly transport: VisionSidecarTransport;
  private readonly clock: ClockFn;
  private readonly timers: TimerScheduler;

  private handle: VisionSidecarProcessHandle | null = null;
  private starting = false;
  private shuttingDown = false;
  private inUse = false;
  private lastUsedAtMs = 0;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private lastError: string | null = null;
  private lockChain: Promise<void> = Promise.resolve();

  constructor(options: VisionSidecarManagerOptions) {
    this.dataDir = options.dataDir;
    this.getIdleTimeoutMinutes = options.getIdleTimeoutMinutes;
    this.idleTimeoutMsOverride = options.idleTimeoutMs;
    this.transport = options.transport ?? createDefaultVisionSidecarTransport();
    this.clock = options.clock ?? (() => Date.now());
    this.timers = options.timers ?? {
      setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
      clearTimeout: (handle) => globalThis.clearTimeout(handle),
    };
  }

  private getEffectiveIdleTimeoutMinutes(): number {
    const raw = this.getIdleTimeoutMinutes();
    if (!Number.isFinite(raw) || raw < 1) {
      return DEFAULT_SIDECAR_IDLE_TIMEOUT_MINUTES;
    }
    return Math.min(240, Math.round(raw));
  }

  private getEffectiveIdleTimeoutMs(): number {
    if (this.idleTimeoutMsOverride !== undefined) {
      return this.idleTimeoutMsOverride;
    }
    return this.getEffectiveIdleTimeoutMinutes() * 60_000;
  }

  private buildStatus(
    status: VisionSidecarStatus['status'],
    overrides: Partial<VisionSidecarStatus> = {},
  ): VisionSidecarStatus {
    return {
      status,
      gpuName: null,
      cudaAvailable: false,
      modelsLoaded: false,
      idleTimeoutMinutes: this.getEffectiveIdleTimeoutMinutes(),
      indexImageCount: 0,
      indexTargetCount: 0,
      pipelineVersion: null,
      errorMessage: null,
      ...overrides,
    };
  }

  private async withLock<T>(fn: () => Promise<T>): Promise<T> {
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const prev = this.lockChain;
    this.lockChain = prev.then(
      () => next,
      () => next,
    );
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== null) {
      this.timers.clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private scheduleIdleTimer(): void {
    this.clearIdleTimer();
    const timeoutMs = this.getEffectiveIdleTimeoutMs();
    if (this.shuttingDown || timeoutMs <= 0 || !this.handle) {
      return;
    }
    const scheduledAtMs = this.lastUsedAtMs;
    this.idleTimer = this.timers.setTimeout(() => {
      void this.withLock(async () => {
        if (!this.inUse && this.handle && this.lastUsedAtMs === scheduledAtMs) {
          await this.stopLocked();
        }
      });
    }, timeoutMs);
  }

  private async stopLocked(): Promise<void> {
    this.clearIdleTimer();
    const active = this.handle;
    this.handle = null;
    if (active) {
      await active.stop().catch(() => undefined);
    }
  }

  private async ensureHandleLocked(signal?: AbortSignal): Promise<VisionSidecarProcessHandle> {
    if (this.handle) {
      return this.handle;
    }
    this.starting = true;
    this.lastError = null;
    try {
      const handle = await this.transport.start({ dataDir: this.dataDir, signal });
      handle.onExit?.((err) => {
        if (this.handle === handle) {
          this.clearIdleTimer();
          this.handle = null;
          if (err && !this.shuttingDown) {
            this.lastError = err.message;
          }
        }
      });
      this.handle = handle;
      return handle;
    } finally {
      this.starting = false;
    }
  }

  private async readHandleStatus(handle: VisionSidecarProcessHandle): Promise<VisionSidecarStatus> {
    try {
      const raw = await handle.health();
      const normalizedStatus: VisionSidecarStatus['status'] =
        raw.status === 'ready'
          ? 'ready'
          : raw.status === 'loading'
            ? 'starting'
            : raw.status === 'error'
              ? 'error'
              : 'ready';
      return this.buildStatus(normalizedStatus, {
        gpuName: raw.gpuName ?? null,
        cudaAvailable: Boolean(raw.cudaAvailable),
        modelsLoaded: Boolean(raw.modelsLoaded),
        indexImageCount: raw.indexImageCount ?? 0,
        indexTargetCount: raw.indexTargetCount ?? 0,
        pipelineVersion: raw.pipelineVersion ?? null,
        errorMessage: raw.errorMessage ?? null,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Vision sidecar health check failed';
      this.lastError = message;
      await this.stopLocked();
      return this.buildStatus('error', { errorMessage: message });
    }
  }

  isInstalled(): boolean {
    return this.transport.isInstalled(this.dataDir);
  }

  async getStatus(): Promise<VisionSidecarStatus> {
    if (!this.isInstalled()) {
      return this.buildStatus('not_installed');
    }
    if (this.starting) {
      return this.buildStatus('starting');
    }
    if (this.handle) {
      return this.readHandleStatus(this.handle);
    }
    if (this.lastError) {
      return this.buildStatus('error', { errorMessage: this.lastError });
    }
    return this.buildStatus('idle');
  }

  async start(signal?: AbortSignal): Promise<VisionSidecarStatus> {
    if (!this.isInstalled()) {
      return this.buildStatus('not_installed');
    }
    if (this.shuttingDown) {
      return this.buildStatus('idle');
    }

    return this.withLock(async () => {
      if (!this.isInstalled()) {
        return this.buildStatus('not_installed');
      }
      if (this.shuttingDown) {
        return this.buildStatus('idle');
      }
      this.clearIdleTimer();
      try {
        const handle = await this.ensureHandleLocked(signal);
        this.lastUsedAtMs = this.clock();
        this.scheduleIdleTimer();
        return await this.readHandleStatus(handle);
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Failed to start vision sidecar';
        this.lastError = message;
        await this.stopLocked();
        return this.buildStatus('error', { errorMessage: message });
      }
    });
  }

  async stop(): Promise<VisionSidecarStatus> {
    return this.withLock(async () => {
      this.lastError = null;
      await this.stopLocked();
      return this.buildStatus(this.isInstalled() ? 'idle' : 'not_installed');
    });
  }

  private async withSidecarOperation<T>(
    fallbackErrorMessage: string,
    signal: AbortSignal | undefined,
    run: (handle: VisionSidecarProcessHandle) => Promise<T>,
    errorContext?: string,
  ): Promise<
    | { ok: true; status: VisionSidecarStatus; value: T }
    | { ok: false; status: VisionSidecarStatus; value: null }
  > {
    if (!this.isInstalled() || this.shuttingDown) {
      return {
        ok: false,
        status: await this.getStatus(),
        value: null,
      };
    }

    return this.withLock(async () => {
      if (!this.isInstalled() || this.shuttingDown) {
        return {
          ok: false,
          status: this.buildStatus(this.isInstalled() ? 'idle' : 'not_installed'),
          value: null,
        };
      }

      this.clearIdleTimer();
      this.inUse = true;
      try {
        const handle = await this.ensureHandleLocked(signal);
        const value = await run(handle);
        this.lastError = null;
        this.lastUsedAtMs = this.clock();
        const status = await this.readHandleStatus(handle);
        return {
          ok: true,
          status,
          value,
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : fallbackErrorMessage;
        const isAbort = err instanceof DOMException && err.name === 'AbortError';
        if (!isAbort) {
          const detail = err instanceof Error ? (err.stack ?? err.message) : String(err);
          console.error(`[vision-sidecar] ${errorContext ?? fallbackErrorMessage}: ${detail}`);
        }
        this.lastError = message;
        return {
          ok: false,
          status: this.buildStatus('error', { errorMessage: message }),
          value: null,
        };
      } finally {
        this.inUse = false;
        this.lastUsedAtMs = this.clock();
        if (!this.shuttingDown && this.handle) {
          this.scheduleIdleTimer();
        }
      }
    });
  }

  async indexReferences(
    req: { referenceDir: string; forceRebuild?: boolean },
    signal?: AbortSignal,
  ): Promise<VisionSidecarIndexOperationResult> {
    const op = await this.withSidecarOperation(
      'Vision sidecar indexing failed',
      signal,
      async (handle) => {
        const res = await handle.indexReferences(req, signal);
        return {
          totalImages: res.totalImages,
          indexedCount: res.indexedCount,
          skippedCount: res.skippedCount,
          removedCount: res.removedCount,
          elapsedMs: res.elapsedMs,
          ...(res.targets ? { targets: res.targets } : {}),
        };
      },
    );
    return {
      ok: op.ok,
      status: op.status,
      result: op.value,
    };
  }

  async scoreBatch(
    req: VisionSidecarScoreRequest,
    signal?: AbortSignal,
  ): Promise<VisionSidecarScoreOperationResult> {
    const photoCount = req.listings.reduce((sum, entry) => sum + entry.photos.length, 0);
    const op = await this.withSidecarOperation(
      'Vision sidecar scoring failed',
      signal,
      (handle) => handle.scoreBatch(req, signal),
      `scoreBatch failed (listings=${req.listings.length}, photos=${photoCount})`,
    );
    return {
      ok: op.ok,
      status: op.status,
      response: op.value,
    };
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    this.clearIdleTimer();
    await this.withLock(async () => {
      await this.stopLocked();
    });
  }
}
