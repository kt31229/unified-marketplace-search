import { type ChildProcess, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveDataDir } from '../src/server/paths.ts';

const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp']);

export interface VisionEvalArgs {
  help: boolean;
  photosDir: string | null;
  refDir: string;
  sidecarUrl: string | null;
  activeTargetIds: string[] | null;
  forceRebuild: boolean;
}

export interface ScoreMatch {
  score: number;
  patchScore: number;
  colorScore: number;
  targetId: string;
  targetName: string;
  referenceImageId: string;
  referenceImageRelativePath: string;
  matchedPhotoUrl: string;
  matchedPhotoIndex: number;
}

function printHelp(): void {
  console.log(
    [
      'Unified Marketplace Search — Local Visual Match Calibration CLI',
      '',
      'Usage:',
      '  npm run vision:eval -- --photos=<dir> [--ref-dir=./reference_images] [--sidecar-url=http://127.0.0.1:8123]',
      '',
      'Options:',
      '  --photos=<dir>        Folder of sample positive/negative photos to score (required)',
      '  --ref-dir=<dir>       Reference Images directory (default: ./reference_images)',
      '  --sidecar-url=<url>   Optional running sidecar URL (default: auto-spawn from local venv)',
      '  --targets=<csv>       Optional comma-separated Reference Target IDs to filter',
      '  --force-rebuild       Force rebuild of Reference Index before scoring',
      '  --help, -h            Show this help message',
    ].join('\n'),
  );
}

export function parseVisionEvalArgs(argv: string[], cwd = process.cwd()): VisionEvalArgs {
  let help = false;
  let photosDir: string | null = null;
  let refDir = path.resolve(cwd, 'reference_images');
  let sidecarUrl: string | null = null;
  let activeTargetIds: string[] | null = null;
  let forceRebuild = false;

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
    }
  }

  return { help, photosDir, refDir, sidecarUrl, activeTargetIds, forceRebuild };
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

async function main(): Promise<number> {
  const args = parseVisionEvalArgs(process.argv.slice(2));
  if (args.help) {
    printHelp();
    return 0;
  }

  if (!args.photosDir) {
    console.error('Missing required --photos=<dir> argument. Use --help for usage.');
    return 1;
  }

  const photoFiles = collectImageFiles(args.photosDir);
  if (photoFiles.length === 0) {
    console.error(`No image files found in ${args.photosDir}`);
    return 1;
  }

  if (!fs.existsSync(args.refDir)) {
    console.error(`Reference directory does not exist: ${args.refDir}`);
    return 1;
  }

  let baseUrl = args.sidecarUrl;
  let spawnedProc: ChildProcess | null = null;

  if (!baseUrl) {
    const dataDir = resolveDataDir({ env: process.env });
    const pythonExe = resolveVenvPythonPath(dataDir);
    if (!fs.existsSync(pythonExe)) {
      console.error(
        `Vision venv Python not found at ${pythonExe}. Run "npm run setup:vision" or pass --sidecar-url.`,
      );
      return 1;
    }
    const port = await getFreePort();
    baseUrl = `http://127.0.0.1:${port}`;
    const hfCacheDir = path.join(dataDir, 'vision', 'hf-cache');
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
          UMS_HF_CACHE_DIR: process.env.UMS_HF_CACHE_DIR || hfCacheDir,
        },
      },
    );
    await waitForHealth(baseUrl, 60_000);
  }

  try {
    const indexRes = await fetch(`${baseUrl}/index`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ referenceDir: args.refDir, forceRebuild: args.forceRebuild }),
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
    console.log(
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

    const scoreRes = await fetch(`${baseUrl}/score`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        referenceDir: args.refDir,
        activeTargetIds: args.activeTargetIds,
        returnEmbeddings: false,
        listings,
      }),
    });
    if (!scoreRes.ok) {
      throw new Error(`POST /score failed (${scoreRes.status}): ${await scoreRes.text()}`);
    }
    const scoreBody = (await scoreRes.json()) as {
      results: Record<string, ScoreMatch | null>;
    };

    const rows = listings.map((entry) => ({
      photo: entry.listingKey,
      match: scoreBody.results[entry.listingKey] ?? null,
    }));
    rows.sort((a, b) => (b.match?.score ?? -1) - (a.match?.score ?? -1));

    console.log('');
    console.log('Photo | Score | Patch | Color | Reference Target | Reference Image');
    console.log('------|-------|-------|-------|------------------|----------------');
    for (const row of rows) {
      if (!row.match) {
        console.log(`${row.photo} | N/A | N/A | N/A | (no match) | -`);
        continue;
      }
      const m = row.match;
      console.log(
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

main()
  .then((code) => {
    process.exit(code);
  })
  .catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
