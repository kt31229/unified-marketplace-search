import { type ChildProcess, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  getVisionHfCacheDir,
  getVisionTorchCacheDir,
  resolveDataDir,
} from '../src/server/paths.ts';

const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp']);

export type MatcherMode = 'none' | 'aliked_lightglue' | 'loftr' | 'efficientloftr';

export const ALL_BENCHMARK_MATCHERS: readonly MatcherMode[] = [
  'none',
  'aliked_lightglue',
  'loftr',
  'efficientloftr',
];

const VALID_MATCHERS = new Set<string>(ALL_BENCHMARK_MATCHERS);

export interface VisionEvalArgs {
  help: boolean;
  photosDir: string | null;
  refDir: string;
  sidecarUrl: string | null;
  activeTargetIds: string[] | null;
  forceRebuild: boolean;
  benchmark: boolean;
  matchers: MatcherMode[] | null;
  stage1Floor: number | null;
  tau: number | null;
  wLocal: number | null;
  error: string | null;
}

export interface EvalMatchResult {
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

export interface EvalDiagnostics {
  matcherMode: MatcherMode;
  matcherName: string | null;
  elapsedMs: number;
  peakVramMb: number | null;
  perListingLatencyMs: Record<string, number>;
}

export interface VisionEvalIo {
  log: (line: string) => void;
  error: (line: string) => void;
}

function printHelp(log: (line: string) => void): void {
  log(
    [
      'Unified Marketplace Search — Local Visual Match Calibration CLI',
      '',
      'Usage:',
      '  npm run vision:eval -- --photos=<dir> [--ref-dir=./reference_images] [--benchmark] [--matchers=none,aliked_lightglue,loftr,efficientloftr]',
      '',
      'Options:',
      '  --photos=<dir>         Folder of local test photos to score (required)',
      '  --ref-dir=<dir>        Reference Images directory (default: ./reference_images)',
      '  --sidecar-url=<url>    Optional running sidecar URL (default: auto-spawn from local venv)',
      '  --targets=<csv>        Optional comma-separated Reference Target IDs to filter',
      '  --force-rebuild        Force rebuild of Reference Index before scoring',
      '  --benchmark            Run side-by-side benchmark across Stage 1 and Stage 2 matchers',
      '  --matchers=<csv>       Comma-separated matchers: none,aliked_lightglue,loftr,efficientloftr',
      '  --stage1-floor=<num>   Override Stage 1 score floor for Stage 2 triggering',
      '  --tau=<num>            Override Stage 2 saturation constant tau',
      '  --w-local=<num>        Override Stage 2 local blend weight w_local',
      '  --help, -h             Show this help message',
    ].join('\n'),
  );
}

function parseFiniteNumberFlag(
  raw: string,
  flagName: string,
): { value: number | null; error: string | null } {
  if (raw.length === 0) {
    return { value: null, error: `Missing numeric value for ${flagName}` };
  }
  const num = Number(raw);
  if (!Number.isFinite(num)) {
    return { value: null, error: `Invalid numeric value for ${flagName}: "${raw}"` };
  }
  return { value: num, error: null };
}

export function parseVisionEvalArgs(argv: string[], cwd = process.cwd()): VisionEvalArgs {
  let help = false;
  let photosDir: string | null = null;
  let refDir = path.resolve(cwd, 'reference_images');
  let sidecarUrl: string | null = null;
  let activeTargetIds: string[] | null = null;
  let forceRebuild = false;
  let benchmark = false;
  let matchers: MatcherMode[] | null = null;
  let stage1Floor: number | null = null;
  let tau: number | null = null;
  let wLocal: number | null = null;
  let error: string | null = null;

  for (const arg of argv) {
    if (arg === '--help' || arg === '-h') {
      help = true;
    } else if (arg.startsWith('--photos=')) {
      const value = arg.slice('--photos='.length).trim();
      photosDir = value ? path.resolve(cwd, value) : null;
    } else if (arg.startsWith('--ref-dir=')) {
      const value = arg.slice('--ref-dir='.length).trim();
      if (value) {
        refDir = path.resolve(cwd, value);
      }
    } else if (arg.startsWith('--sidecar-url=')) {
      const value = arg.slice('--sidecar-url='.length).trim();
      sidecarUrl = value ? value.replace(/\/+$/, '') : null;
    } else if (arg.startsWith('--targets=')) {
      const raw = arg.slice('--targets='.length).trim();
      const parsed = raw
        .split(',')
        .map((item) => item.trim())
        .filter((item) => item.length > 0);
      activeTargetIds = parsed.length > 0 ? parsed : null;
    } else if (arg === '--force-rebuild') {
      forceRebuild = true;
    } else if (arg === '--benchmark') {
      benchmark = true;
    } else if (arg.startsWith('--matchers=')) {
      const raw = arg.slice('--matchers='.length).trim();
      const parsed = raw
        .split(',')
        .map((item) => item.trim())
        .filter((item) => item.length > 0);
      for (const m of parsed) {
        if (!VALID_MATCHERS.has(m)) {
          error = `Invalid matcher "${m}". Valid matchers: ${ALL_BENCHMARK_MATCHERS.join(', ')}`;
          break;
        }
      }
      if (!error) {
        if (parsed.length === 0) {
          error = `Missing matcher list for --matchers=. Valid matchers: ${ALL_BENCHMARK_MATCHERS.join(', ')}`;
        } else {
          benchmark = true;
          matchers = parsed as MatcherMode[];
        }
      }
    } else if (arg.startsWith('--stage1-floor=')) {
      const res = parseFiniteNumberFlag(
        arg.slice('--stage1-floor='.length).trim(),
        '--stage1-floor',
      );
      if (res.error) error = res.error;
      else stage1Floor = res.value;
    } else if (arg.startsWith('--tau=')) {
      const res = parseFiniteNumberFlag(arg.slice('--tau='.length).trim(), '--tau');
      if (res.error) error = res.error;
      else tau = res.value;
    } else if (arg.startsWith('--w-local=')) {
      const res = parseFiniteNumberFlag(arg.slice('--w-local='.length).trim(), '--w-local');
      if (res.error) error = res.error;
      else wLocal = res.value;
    }
  }

  if (benchmark && matchers === null && !error) {
    matchers = [...ALL_BENCHMARK_MATCHERS];
  }

  return {
    help,
    photosDir,
    refDir,
    sidecarUrl,
    activeTargetIds,
    forceRebuild,
    benchmark,
    matchers,
    stage1Floor,
    tau,
    wLocal,
    error,
  };
}

function collectImageFiles(dirPath: string): string[] {
  if (!fs.existsSync(dirPath)) {
    return [];
  }
  const results: string[] = [];
  const walk = (current: string) => {
    const entries = fs.readdirSync(current, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile() && IMAGE_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
        results.push(fullPath);
      }
    }
  };
  walk(dirPath);
  return results;
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        server.close(() => reject(new Error('Failed to allocate loopback port')));
        return;
      }
      const { port } = addr;
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function resolveVenvPythonPath(dataDir: string): string {
  return process.platform === 'win32'
    ? path.join(dataDir, 'vision', 'venv', 'Scripts', 'python.exe')
    : path.join(dataDir, 'vision', 'venv', 'bin', 'python');
}

async function waitForHealth(baseUrl: string, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/health`);
      if (res.ok) {
        return;
      }
    } catch {
      // Retry until ready
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`Vision sidecar at ${baseUrl} did not become healthy within ${timeoutMs}ms`);
}

function formatScoreCell(score: number | null | undefined): string {
  if (score === null || score === undefined) {
    return '-';
  }
  return `${score.toFixed(3)} (${(score * 100).toFixed(1)}%)`;
}

function formatOptNumber(val: number | null | undefined, digits = 3): string {
  if (val === null || val === undefined) {
    return '-';
  }
  return val.toFixed(digits);
}

export async function runVisionEval(
  args: VisionEvalArgs,
  io: VisionEvalIo = { log: console.log, error: console.error },
): Promise<number> {
  if (args.error) {
    io.error(args.error);
    return 1;
  }

  if (args.help) {
    printHelp(io.log);
    return 0;
  }

  if (!args.photosDir) {
    io.error('Missing required --photos=<dir> argument. Use --help for usage.');
    return 1;
  }

  const photoFiles = collectImageFiles(args.photosDir);
  if (photoFiles.length === 0) {
    io.error(`No image files found in ${args.photosDir}`);
    return 1;
  }

  if (!fs.existsSync(args.refDir)) {
    io.error(`Reference directory does not exist: ${args.refDir}`);
    return 1;
  }

  let baseUrl = args.sidecarUrl;
  let spawnedProc: ChildProcess | null = null;

  if (!baseUrl) {
    const dataDir = resolveDataDir({ env: process.env });
    const pythonExe = resolveVenvPythonPath(dataDir);
    if (!fs.existsSync(pythonExe)) {
      io.error(
        `Vision venv Python not found at ${pythonExe}. Run "npm run setup:vision" or pass --sidecar-url.`,
      );
      return 1;
    }
    const port = await getFreePort();
    baseUrl = `http://127.0.0.1:${port}`;
    const hfCacheDir = getVisionHfCacheDir(dataDir);
    const torchCacheDir = getVisionTorchCacheDir(dataDir);
    fs.mkdirSync(hfCacheDir, { recursive: true });
    fs.mkdirSync(torchCacheDir, { recursive: true });
    spawnedProc = spawn(
      pythonExe,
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
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...process.env,
          HF_HOME: process.env.HF_HOME || hfCacheDir,
          TORCH_HOME: process.env.TORCH_HOME || torchCacheDir,
          UMS_HF_CACHE_DIR: process.env.UMS_HF_CACHE_DIR || hfCacheDir,
        },
      },
    );
    await waitForHealth(baseUrl, 60_000);
  }

  try {
    const benchmarkMatchers = args.benchmark
      ? (args.matchers ?? [...ALL_BENCHMARK_MATCHERS])
      : null;
    const includeSemiDenseCrop =
      !benchmarkMatchers || benchmarkMatchers.some((m) => m === 'loftr' || m === 'efficientloftr');

    const indexRes = await fetch(`${baseUrl}/index`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        referenceDir: args.refDir,
        forceRebuild: args.forceRebuild,
        includeSemiDenseCrop,
      }),
    });
    if (!indexRes.ok) {
      throw new Error(`POST /index failed (${indexRes.status}): ${await indexRes.text()}`);
    }
    const indexBody = (await indexRes.json()) as {
      totalImages: number;
      indexedCount: number;
      skippedCount: number;
      removedCount: number;
      targets: Array<{ id: string; name: string; imageCount: number }>;
    };
    io.log(
      `Indexed ${indexBody.totalImages} Reference Images across ${indexBody.targets.length} Reference Targets (indexed=${indexBody.indexedCount}, skipped=${indexBody.skippedCount}, removed=${indexBody.removedCount})`,
    );

    const listings = photoFiles.map((filePath) => {
      const rel = path.relative(args.photosDir!, filePath).replaceAll('\\', '/');
      const b64 = fs.readFileSync(filePath).toString('base64');
      return {
        listingKey: rel,
        photos: [
          {
            photoIndex: 0,
            photoUrl: pathToFileURL(filePath).href,
            imageBase64: b64,
          },
        ],
      };
    });

    const baseScoreOverrides: Record<string, unknown> = {};
    if (args.stage1Floor !== null) baseScoreOverrides.stage1Floor = args.stage1Floor;
    if (args.tau !== null) baseScoreOverrides.stage2Tau = args.tau;
    if (args.wLocal !== null) baseScoreOverrides.stage2LocalWeight = args.wLocal;

    if (benchmarkMatchers) {
      const runs: Array<{
        matcher: MatcherMode;
        results: Record<string, EvalMatchResult | null>;
        diagnostics: EvalDiagnostics | null;
      }> = [];

      for (const matcher of benchmarkMatchers) {
        const scoreRes = await fetch(`${baseUrl}/score`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            referenceDir: args.refDir,
            activeTargetIds: args.activeTargetIds,
            returnEmbeddings: false,
            matcherMode: matcher,
            includeDiagnostics: true,
            ...baseScoreOverrides,
            listings,
          }),
        });
        if (!scoreRes.ok) {
          throw new Error(
            `POST /score (${matcher}) failed (${scoreRes.status}): ${await scoreRes.text()}`,
          );
        }
        const scoreBody = (await scoreRes.json()) as {
          results: Record<string, EvalMatchResult | null>;
          diagnostics?: EvalDiagnostics;
        };
        runs.push({
          matcher,
          results: scoreBody.results,
          diagnostics: scoreBody.diagnostics ?? null,
        });
      }

      const sortedPhotos = listings
        .map((entry) => {
          const maxScore = Math.max(
            ...runs.map((run) => run.results[entry.listingKey]?.score ?? -1),
          );
          return { photo: entry.listingKey, maxScore };
        })
        .sort((a, b) => b.maxScore - a.maxScore);

      io.log('');
      io.log(
        'Photo | Matcher | Score | Patch | Color | Local | Matches | Latency (ms) | Peak VRAM (MB) | Reference Target',
      );
      io.log(
        '------|---------|-------|-------|-------|-------|---------|--------------|----------------|-----------------',
      );
      for (const { photo } of sortedPhotos) {
        for (const run of runs) {
          const m = run.results[photo] ?? null;
          const latencyMs = run.diagnostics?.perListingLatencyMs?.[photo];
          const vramMb = run.diagnostics?.peakVramMb;
          if (!m) {
            io.log(
              `${photo} | ${run.matcher} | N/A | N/A | N/A | - | - | ${formatOptNumber(latencyMs, 1)} | ${formatOptNumber(vramMb, 1)} | (no match)`,
            );
            continue;
          }
          io.log(
            `${photo} | ${run.matcher} | ${formatScoreCell(m.score)} | ${m.patchScore.toFixed(3)} | ${m.colorScore.toFixed(3)} | ${formatOptNumber(m.localScore, 3)} | ${m.localMatchCount ?? '-'} | ${formatOptNumber(latencyMs, 1)} | ${formatOptNumber(vramMb, 1)} | ${m.targetName}`,
          );
        }
      }

      io.log('');
      io.log('Matcher | Avg Score | Total (ms) | Peak VRAM (MB)');
      io.log('--------|-----------|------------|---------------');
      for (const run of runs) {
        const scores = listings
          .map((entry) => run.results[entry.listingKey]?.score)
          .filter((s): s is number => typeof s === 'number');
        const avgScore =
          scores.length > 0 ? scores.reduce((acc, s) => acc + s, 0) / scores.length : null;
        io.log(
          `${run.matcher} | ${formatOptNumber(avgScore, 3)} | ${formatOptNumber(run.diagnostics?.elapsedMs, 1)} | ${formatOptNumber(run.diagnostics?.peakVramMb, 1)}`,
        );
      }

      return 0;
    }

    const scoreRes = await fetch(`${baseUrl}/score`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        referenceDir: args.refDir,
        activeTargetIds: args.activeTargetIds,
        returnEmbeddings: false,
        ...baseScoreOverrides,
        listings,
      }),
    });
    if (!scoreRes.ok) {
      throw new Error(`POST /score failed (${scoreRes.status}): ${await scoreRes.text()}`);
    }
    const scoreBody = (await scoreRes.json()) as {
      results: Record<string, EvalMatchResult | null>;
    };

    const rows = listings.map((entry) => ({
      photo: entry.listingKey,
      match: scoreBody.results[entry.listingKey] ?? null,
    }));
    rows.sort((a, b) => (b.match?.score ?? -1) - (a.match?.score ?? -1));

    io.log('');
    io.log('Photo | Score | Patch | Color | Reference Target | Reference Image');
    io.log('------|-------|-------|-------|------------------|----------------');
    for (const row of rows) {
      if (!row.match) {
        io.log(`${row.photo} | N/A | N/A | N/A | (no match) | -`);
        continue;
      }
      const m = row.match;
      io.log(
        `${row.photo} | ${m.score.toFixed(3)} (${(m.score * 100).toFixed(1)}%) | ${m.patchScore.toFixed(3)} | ${m.colorScore.toFixed(3)} | ${m.targetName} | ${m.referenceImageRelativePath}`,
      );
    }

    return 0;
  } finally {
    if (spawnedProc) {
      try {
        await fetch(`${baseUrl}/shutdown`, { method: 'POST' });
      } catch {
        // Ignore shutdown error
      }
      spawnedProc.kill();
    }
  }
}

const isMainModule =
  typeof process.argv[1] === 'string' &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMainModule) {
  runVisionEval(parseVisionEvalArgs(process.argv.slice(2)))
    .then((code) => {
      process.exit(code);
    })
    .catch((err) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    });
}
