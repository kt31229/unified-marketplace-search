import fs from 'node:fs';
import path from 'node:path';
import type { ReferenceImage, ReferenceTarget } from '../shared/index.ts';
import { getDefaultReferenceImagesDir } from './paths.ts';

const IMAGE_CONTENT_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
};

export function isSupportedReferenceImageExtension(filename: string): boolean {
  const ext = path.extname(filename).toLowerCase();
  return ext in IMAGE_CONTENT_TYPES;
}

export function getReferenceImageContentType(filename: string): string {
  const ext = path.extname(filename).toLowerCase();
  return IMAGE_CONTENT_TYPES[ext] ?? 'application/octet-stream';
}

export function isSwatchFilename(filename: string): boolean {
  return filename.toLowerCase().includes('swatch');
}

export function isTextureFilename(filename: string): boolean {
  return filename.toLowerCase().includes('texture');
}

export function resolveReferenceImagesDir(
  configuredDir: string | null | undefined,
  cwd: string = process.cwd(),
): string {
  const trimmed = configuredDir?.trim();
  return trimmed ? path.resolve(trimmed) : getDefaultReferenceImagesDir(cwd);
}

function buildReferenceImage(filename: string, relativePath: string): ReferenceImage {
  return {
    id: relativePath,
    filename,
    relativePath,
    isSwatch: isSwatchFilename(filename),
    isTexture: isTextureFilename(filename),
    masked: false,
  };
}

/**
 * Discovers Reference Targets from a local reference images directory:
 * - Immediate subdirectories become one Reference Target containing all supported images flat inside.
 * - Loose root-level image files become single-image Reference Targets named after their base filename.
 */
export function discoverReferenceTargets(rootDir: string): {
  exists: boolean;
  targets: ReferenceTarget[];
} {
  if (!fs.existsSync(rootDir)) {
    return { exists: false, targets: [] };
  }

  let rootStat: fs.Stats;
  try {
    rootStat = fs.statSync(rootDir);
  } catch {
    return { exists: false, targets: [] };
  }

  if (!rootStat.isDirectory()) {
    return { exists: false, targets: [] };
  }

  const entries = fs
    .readdirSync(rootDir, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));

  const targets: ReferenceTarget[] = [];

  for (const entry of entries) {
    if (entry.isDirectory()) {
      const subDir = path.join(rootDir, entry.name);
      const children = fs
        .readdirSync(subDir, { withFileTypes: true })
        .filter((child) => child.isFile() && isSupportedReferenceImageExtension(child.name))
        .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));

      if (children.length === 0) {
        continue;
      }

      const images = children.map((child) =>
        buildReferenceImage(child.name, `${entry.name}/${child.name}`),
      );
      const swatchCount = images.filter((img) => img.isSwatch).length;
      const textureCount = images.filter((img) => img.isTexture).length;

      targets.push({
        id: entry.name,
        name: entry.name,
        kind: 'directory',
        imageCount: images.length,
        swatchCount,
        textureCount,
        images,
      });
    } else if (entry.isFile() && isSupportedReferenceImageExtension(entry.name)) {
      const image = buildReferenceImage(entry.name, entry.name);
      targets.push({
        id: entry.name,
        name: path.parse(entry.name).name,
        kind: 'file',
        imageCount: 1,
        swatchCount: image.isSwatch ? 1 : 0,
        textureCount: image.isTexture ? 1 : 0,
        images: [image],
      });
    }
  }

  return { exists: true, targets };
}

export type SafeReferenceImageResolution =
  | { ok: true; filePath: string; contentType: string }
  | { ok: false; status: 400 | 404; error: string };

/**
 * Resolves a requested relative Reference Image path strictly within `rootDir`,
 * rejecting traversal (`..`), absolute paths, unsupported extensions, and symlinks escaping `rootDir`.
 */
export function resolveSafeReferenceImagePath(
  rootDir: string,
  requestedPath: string,
): SafeReferenceImageResolution {
  if (!requestedPath || requestedPath.includes('\0')) {
    return { ok: false, status: 400, error: 'Missing or invalid reference image path.' };
  }

  if (
    path.isAbsolute(requestedPath) ||
    /^[a-zA-Z]:/.test(requestedPath) ||
    requestedPath.startsWith('/') ||
    requestedPath.startsWith('\\')
  ) {
    return { ok: false, status: 400, error: 'Absolute paths are not allowed.' };
  }

  const segments = requestedPath.split(/[/\\]/);
  if (segments.some((seg) => seg === '' || seg === '.' || seg === '..')) {
    return { ok: false, status: 400, error: 'Path traversal segments are not allowed.' };
  }

  if (!isSupportedReferenceImageExtension(requestedPath)) {
    return { ok: false, status: 400, error: 'Unsupported reference image extension.' };
  }

  if (!fs.existsSync(rootDir)) {
    return { ok: false, status: 404, error: 'Reference directory does not exist.' };
  }

  const realRoot = fs.realpathSync(rootDir);
  const candidate = path.resolve(realRoot, ...segments);
  const relCandidate = path.relative(realRoot, candidate);
  if (!relCandidate || relCandidate.startsWith('..') || path.isAbsolute(relCandidate)) {
    return { ok: false, status: 400, error: 'Path escapes reference directory.' };
  }

  if (!fs.existsSync(candidate)) {
    return { ok: false, status: 404, error: 'Reference image not found.' };
  }

  const realCandidate = fs.realpathSync(candidate);
  const relReal = path.relative(realRoot, realCandidate);
  if (!relReal || relReal.startsWith('..') || path.isAbsolute(relReal)) {
    return { ok: false, status: 400, error: 'Symlink escapes reference directory.' };
  }

  const stat = fs.statSync(realCandidate);
  if (!stat.isFile()) {
    return { ok: false, status: 404, error: 'Reference image not found.' };
  }

  return {
    ok: true,
    filePath: realCandidate,
    contentType: getReferenceImageContentType(realCandidate),
  };
}
