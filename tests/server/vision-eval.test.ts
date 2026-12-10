import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseVisionEvalArgs, runVisionEval } from '../../scripts/vision-eval.ts';

const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c4944415408d763f8cfc000000301010018dd8db00000000049454e44ae426082',
  'hex',
);

const tempDirs: string[] = [];
const activeServers: http.Server[] = [];

function createTempDir(prefix = 'ums-vision-eval-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (activeServers.length > 0) {
    const srv = activeServers.pop();
    if (srv) {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('vision:eval CLI parsing & side-by-side benchmark', () => {
  it('parses single-mode, --benchmark, --matchers, calibration overrides, and rejects invalid matchers', () => {
    const cwd = path.resolve('C:/workspace');
    const single = parseVisionEvalArgs(['--photos=photos'], cwd);
    expect(single.error).toBeNull();
    expect(single.benchmark).toBe(false);
    expect(single.matchers).toBeNull();
    expect(single.stage1Floor).toBeNull();
    expect(single.tau).toBeNull();
    expect(single.wLocal).toBeNull();

    const benchDefault = parseVisionEvalArgs(['--photos=photos', '--benchmark'], cwd);
    expect(benchDefault.error).toBeNull();
    expect(benchDefault.benchmark).toBe(true);
    expect(benchDefault.matchers).toEqual(['none', 'aliked_lightglue', 'loftr', 'efficientloftr']);

    const benchCustom = parseVisionEvalArgs(
      [
        '--photos=photos',
        '--matchers=none,loftr',
        '--stage1-floor=0.55',
        '--tau=12',
        '--w-local=0.4',
      ],
      cwd,
    );
    expect(benchCustom.error).toBeNull();
    expect(benchCustom.benchmark).toBe(true);
    expect(benchCustom.matchers).toEqual(['none', 'loftr']);
    expect(benchCustom.stage1Floor).toBe(0.55);
    expect(benchCustom.tau).toBe(12);
    expect(benchCustom.wLocal).toBe(0.4);

    const invalid = parseVisionEvalArgs(['--photos=photos', '--matchers=none,bogus'], cwd);
    expect(invalid.error).toContain('bogus');

    const emptyMatchers = parseVisionEvalArgs(['--photos=photos', '--matchers='], cwd);
    expect(emptyMatchers.error).toContain('--matchers=');

    const emptyFloor = parseVisionEvalArgs(['--photos=photos', '--stage1-floor='], cwd);
    expect(emptyFloor.error).toContain('--stage1-floor');
  });

  it('runs side-by-side benchmark against a local stub HTTP sidecar and prints comparison tables', async () => {
    const rootDir = createTempDir();
    const photosDir = path.join(rootDir, 'photos');
    const refDir = path.join(rootDir, 'refs');
    fs.mkdirSync(photosDir, { recursive: true });
    fs.mkdirSync(path.join(refDir, 'dino'), { recursive: true });
    fs.writeFileSync(path.join(photosDir, 'pos_dino.png'), TINY_PNG);
    fs.writeFileSync(path.join(photosDir, 'neg_plaid.png'), TINY_PNG);
    fs.writeFileSync(path.join(refDir, 'dino', 'ref.png'), TINY_PNG);

    const indexRequests: Array<Record<string, unknown>> = [];
    const scoreRequests: Array<Record<string, unknown>> = [];

    const server = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const body = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};

      if (req.method === 'POST' && req.url === '/index') {
        indexRequests.push(body);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            totalImages: 1,
            indexedCount: 1,
            skippedCount: 0,
            removedCount: 0,
            targets: [{ id: 'dino', name: 'dino', imageCount: 1 }],
          }),
        );
        return;
      }

      if (req.method === 'POST' && req.url === '/score') {
        scoreRequests.push(body);
        const mode = String(body.matcherMode ?? 'aliked_lightglue');
        const matcherNames: Record<string, string | null> = {
          none: null,
          aliked_lightglue: 'ALIKED+LightGlue',
          loftr: 'LoFTR',
          efficientloftr: 'EfficientLoFTR',
        };
        const localScores: Record<string, number | null> = {
          none: null,
          aliked_lightglue: 0.78,
          loftr: 0.89,
          efficientloftr: 0.91,
        };
        const matchCounts: Record<string, number | null> = {
          none: null,
          aliked_lightglue: 22,
          loftr: 48,
          efficientloftr: 53,
        };
        const vramByMode: Record<string, number | null> = {
          none: 980.0,
          aliked_lightglue: 1210.5,
          loftr: 1640.2,
          efficientloftr: 1490.0,
        };

        const localScore = localScores[mode] ?? null;
        const posScore = localScore === null ? 0.68 : 0.65 * 0.68 + 0.35 * localScore;
        const negScore = localScore === null ? 0.64 : 0.65 * 0.64 + 0.35 * 0.05;

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            results: {
              'pos_dino.png': {
                score: posScore,
                patchScore: 0.72,
                colorScore: 0.58,
                localScore,
                localMatcher: matcherNames[mode] ?? null,
                localMatchCount: matchCounts[mode] ?? null,
                targetId: 'dino',
                targetName: 'dino',
                referenceImageId: 'dino/ref.png',
                referenceImageRelativePath: 'dino/ref.png',
                matchedPhotoUrl: 'file:///pos_dino.png',
                matchedPhotoIndex: 0,
              },
              'neg_plaid.png': {
                score: negScore,
                patchScore: 0.66,
                colorScore: 0.61,
                localScore: localScore === null ? null : 0.05,
                localMatcher: matcherNames[mode] ?? null,
                localMatchCount: localScore === null ? null : 3,
                targetId: 'dino',
                targetName: 'dino',
                referenceImageId: 'dino/ref.png',
                referenceImageRelativePath: 'dino/ref.png',
                matchedPhotoUrl: 'file:///neg_plaid.png',
                matchedPhotoIndex: 0,
              },
            },
            diagnostics: {
              matcherMode: mode,
              matcherName: matcherNames[mode] ?? null,
              elapsedMs: 42.5,
              peakVramMb: vramByMode[mode] ?? null,
              perListingLatencyMs: {
                'pos_dino.png': 24.1,
                'neg_plaid.png': 18.4,
              },
            },
          }),
        );
        return;
      }

      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    activeServers.push(server);
    const addr = server.address();
    if (!addr || typeof addr === 'string') {
      throw new Error('Expected IPv4 address');
    }
    const sidecarUrl = `http://127.0.0.1:${addr.port}`;

    const logs: string[] = [];
    const errors: string[] = [];
    const args = parseVisionEvalArgs([
      `--photos=${photosDir}`,
      `--ref-dir=${refDir}`,
      `--sidecar-url=${sidecarUrl}`,
      '--benchmark',
      '--stage1-floor=0.55',
      '--tau=12',
      '--w-local=0.4',
    ]);
    const exitCode = await runVisionEval(args, {
      log: (line) => logs.push(line),
      error: (line) => errors.push(line),
    });

    expect(exitCode).toBe(0);
    expect(errors).toEqual([]);
    expect(indexRequests).toHaveLength(1);
    expect(indexRequests[0]).toMatchObject({
      referenceDir: refDir,
      includeSemiDenseCrop: true,
    });
    expect(scoreRequests).toHaveLength(4);
    expect(scoreRequests.map((r) => r.matcherMode)).toEqual([
      'none',
      'aliked_lightglue',
      'loftr',
      'efficientloftr',
    ]);
    for (const reqBody of scoreRequests) {
      expect(reqBody.stage1Floor).toBe(0.55);
      expect(reqBody.stage2Tau).toBe(12);
      expect(reqBody.stage2LocalWeight).toBe(0.4);
      expect(reqBody.includeDiagnostics).toBe(true);
    }

    const output = logs.join('\n');
    expect(output).toContain(
      'Photo | Matcher | Score | Patch | Color | Local | Matches | Latency (ms) | Peak VRAM (MB) | Reference Target',
    );
    expect(output).toContain('pos_dino.png | none |');
    expect(output).toContain('pos_dino.png | aliked_lightglue |');
    expect(output).toContain('pos_dino.png | loftr |');
    expect(output).toContain('pos_dino.png | efficientloftr |');
    expect(output).toContain('48');
    expect(output).toContain('53');
    expect(output).toContain('1640.2');
    expect(output).toContain('Matcher | Avg Score | Total (ms) | Peak VRAM (MB)');
  });
});
