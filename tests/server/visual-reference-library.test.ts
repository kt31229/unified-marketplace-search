import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { type AppInstance, createApp } from '../../src/server/app.ts';
import {
  ReferenceImageSchema,
  ReferenceTargetSchema,
  VisualIndexedImageStatusSchema,
  VisualIndexedTargetSummarySchema,
} from '../../src/shared/index.ts';

const tempDirs: string[] = [];
const activeApps: AppInstance[] = [];

function createTempDir(prefix = 'ums-visual-test-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

// Minimal 1x1 PNG bytes for offline fixture tests
const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c4944415408d763f8cfc000000301010018dd8db00000000049454e44ae426082',
  'hex',
);
const TINY_JPG = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);

afterEach(async () => {
  while (activeApps.length > 0) {
    const instance = activeApps.pop();
    if (instance) {
      await instance.shutdown();
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('Reference Target library & safe Reference Image previews', () => {
  it('returns exists=false and empty targets when configured referenceImagesDir does not exist', async () => {
    const dataDir = createTempDir();
    const missingRefDir = path.join(dataDir, 'does-not-exist');
    const instance = createApp({ dataDir, env: {} });
    activeApps.push(instance);

    await instance.app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ settings: { referenceImagesDir: missingRefDir } }),
    });

    const res = await instance.app.request('/api/visual/targets');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.exists).toBe(false);
    expect(body.resolvedReferenceImagesDir).toBe(path.resolve(missingRefDir));
    expect(body.targets).toEqual([]);
  });

  it('discovers subdirectory Reference Targets, loose root-level files, *swatch* flags, and rescans on demand', async () => {
    const dataDir = createTempDir();
    const refDir = createTempDir('ums-refs-');

    const polarDir = path.join(refDir, 'polar-bears');
    fs.mkdirSync(polarDir, { recursive: true });
    fs.writeFileSync(path.join(polarDir, 'full-garment.png'), TINY_PNG);
    fs.writeFileSync(path.join(polarDir, 'fabric-SWATCH.JPG'), TINY_JPG);
    fs.writeFileSync(path.join(polarDir, 'notes.txt'), 'ignored');
    // Nested sub-subdirectory should not be recursed into
    fs.mkdirSync(path.join(polarDir, 'nested'), { recursive: true });
    fs.writeFileSync(path.join(polarDir, 'nested', 'ignored.png'), TINY_PNG);

    // Loose root-level image
    fs.writeFileSync(path.join(refDir, 'space_shuttles.webp'), TINY_PNG);
    // Ignored non-image root file
    fs.writeFileSync(path.join(refDir, 'README.md'), 'ignore me');

    const instance = createApp({ dataDir, env: {} });
    activeApps.push(instance);

    await instance.app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ settings: { referenceImagesDir: refDir } }),
    });

    const targetsRes = await instance.app.request('/api/visual/targets');
    expect(targetsRes.status).toBe(200);
    const body = await targetsRes.json();

    expect(body.exists).toBe(true);
    expect(body.targets).toHaveLength(2);

    const polarTarget = body.targets.find((t: { name: string }) => t.name === 'polar-bears');
    expect(polarTarget).toBeDefined();
    expect(polarTarget.kind).toBe('directory');
    expect(polarTarget.imageCount).toBe(2);
    expect(polarTarget.swatchCount).toBe(1);
    expect(polarTarget.images.map((i: { filename: string }) => i.filename)).toEqual([
      'fabric-SWATCH.JPG',
      'full-garment.png',
    ]);
    const swatchImg = polarTarget.images.find(
      (i: { filename: string }) => i.filename === 'fabric-SWATCH.JPG',
    );
    const garmentImg = polarTarget.images.find(
      (i: { filename: string }) => i.filename === 'full-garment.png',
    );
    expect(swatchImg.isSwatch).toBe(true);
    expect(swatchImg.relativePath).toBe('polar-bears/fabric-SWATCH.JPG');
    expect(garmentImg.isSwatch).toBe(false);

    const shuttleTarget = body.targets.find((t: { name: string }) => t.name === 'space_shuttles');
    expect(shuttleTarget).toBeDefined();
    expect(shuttleTarget.kind).toBe('file');
    expect(shuttleTarget.imageCount).toBe(1);
    expect(shuttleTarget.swatchCount).toBe(0);
    expect(shuttleTarget.images[0].relativePath).toBe('space_shuttles.webp');

    // Add a new loose swatch image on disk and rescan
    fs.writeFileSync(path.join(refDir, 'red_stripes_swatch.bmp'), TINY_PNG);
    const rescanRes = await instance.app.request('/api/visual/rescan', { method: 'POST' });
    expect(rescanRes.status).toBe(200);
    const rescanBody = await rescanRes.json();
    expect(rescanBody.targets).toHaveLength(3);
    const stripesTarget = rescanBody.targets.find(
      (t: { name: string }) => t.name === 'red_stripes_swatch',
    );
    expect(stripesTarget.swatchCount).toBe(1);
    expect(stripesTarget.images[0].isSwatch).toBe(true);
  });

  it('serves Reference Image previews safely and rejects path traversal, out-of-directory symlinks, and non-image files', async () => {
    const dataDir = createTempDir();
    const refDir = createTempDir('ums-refs-');
    const outsideDir = createTempDir('ums-outside-');

    const polarDir = path.join(refDir, 'polar-bears');
    fs.mkdirSync(polarDir, { recursive: true });
    fs.writeFileSync(path.join(polarDir, 'sample.png'), TINY_PNG);
    fs.writeFileSync(path.join(polarDir, 'secret.txt'), 'not an image');
    fs.writeFileSync(path.join(outsideDir, 'outside.png'), TINY_PNG);

    // Attempt to create a symlink escaping refDir (skip symlink assertion if OS denies unprivileged symlinks)
    const symlinkPath = path.join(polarDir, 'escape-link.png');
    let symlinkCreated = false;
    try {
      fs.symlinkSync(path.join(outsideDir, 'outside.png'), symlinkPath);
      symlinkCreated = true;
    } catch {
      symlinkCreated = false;
    }

    const instance = createApp({ dataDir, env: {} });
    activeApps.push(instance);

    await instance.app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ settings: { referenceImagesDir: refDir } }),
    });

    // Valid image request
    const validRes = await instance.app.request(
      `/api/visual/reference-image?path=${encodeURIComponent('polar-bears/sample.png')}`,
    );
    expect(validRes.status).toBe(200);
    expect(validRes.headers.get('content-type')).toBe('image/png');
    const bytes = Buffer.from(await validRes.arrayBuffer());
    expect(bytes.equals(TINY_PNG)).toBe(true);

    // Reject traversal
    const traversalRes = await instance.app.request(
      `/api/visual/reference-image?path=${encodeURIComponent('../outside.png')}`,
    );
    expect(traversalRes.status).toBe(400);

    // Reject nested traversal
    const nestedTraversalRes = await instance.app.request(
      `/api/visual/reference-image?path=${encodeURIComponent('polar-bears/../../outside.png')}`,
    );
    expect(nestedTraversalRes.status).toBe(400);

    // Reject absolute path
    const absRes = await instance.app.request(
      '/api/visual/reference-image?path=' +
        encodeURIComponent(path.join(outsideDir, 'outside.png')),
    );
    expect(absRes.status).toBe(400);

    // Reject unsupported extension
    const txtRes = await instance.app.request(
      `/api/visual/reference-image?path=${encodeURIComponent('polar-bears/secret.txt')}`,
    );
    expect(txtRes.status).toBe(400);

    // Reject missing file
    const missingRes = await instance.app.request(
      `/api/visual/reference-image?path=${encodeURIComponent('polar-bears/missing.png')}`,
    );
    expect(missingRes.status).toBe(404);

    // Reject escaping symlink if created
    if (symlinkCreated) {
      const symlinkRes = await instance.app.request(
        `/api/visual/reference-image?path=${encodeURIComponent('polar-bears/escape-link.png')}`,
      );
      expect(symlinkRes.status).toBe(400);
    }
  });

  it('flags *texture* and *textures* filenames case-insensitively and computes textureCount on targets', async () => {
    const dataDir = createTempDir();
    const refDir = createTempDir('ums-texture-refs-');

    const plaidDir = path.join(refDir, 'plaid-prints');
    fs.mkdirSync(plaidDir, { recursive: true });
    fs.writeFileSync(path.join(plaidDir, 'Red_TEXTURE_plaid.png'), TINY_PNG);
    fs.writeFileSync(path.join(plaidDir, 'blue-textures-swatch.jpg'), TINY_JPG);
    fs.writeFileSync(path.join(plaidDir, 'full-garment.png'), TINY_PNG);

    // Loose root-level texture image
    fs.writeFileSync(path.join(refDir, 'stripes_texture.webp'), TINY_PNG);

    const instance = createApp({ dataDir, env: {} });
    activeApps.push(instance);

    await instance.app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ settings: { referenceImagesDir: refDir } }),
    });

    const targetsRes = await instance.app.request('/api/visual/targets');
    expect(targetsRes.status).toBe(200);
    const body = await targetsRes.json();

    const plaidTarget = body.targets.find((t: { name: string }) => t.name === 'plaid-prints');
    expect(plaidTarget).toBeDefined();
    expect(plaidTarget.textureCount).toBe(2);
    expect(plaidTarget.swatchCount).toBe(1);

    const redTexture = plaidTarget.images.find(
      (i: { filename: string }) => i.filename === 'Red_TEXTURE_plaid.png',
    );
    const blueTexturesSwatch = plaidTarget.images.find(
      (i: { filename: string }) => i.filename === 'blue-textures-swatch.jpg',
    );
    const garment = plaidTarget.images.find(
      (i: { filename: string }) => i.filename === 'full-garment.png',
    );
    expect(redTexture.isTexture).toBe(true);
    expect(redTexture.isSwatch).toBe(false);
    expect(blueTexturesSwatch.isTexture).toBe(true);
    expect(blueTexturesSwatch.isSwatch).toBe(true);
    expect(garment.isTexture).toBe(false);

    const looseTarget = body.targets.find((t: { name: string }) => t.name === 'stripes_texture');
    expect(looseTarget).toBeDefined();
    expect(looseTarget.textureCount).toBe(1);
    expect(looseTarget.images[0].isTexture).toBe(true);
  });

  it('keeps rescan summary schemas in parity with discovery metadata flags and counts', () => {
    const discoveryImageFlags = Object.keys(ReferenceImageSchema.shape).filter(
      (key) => key.startsWith('is') || key === 'masked',
    );
    const rescanImageKeys = new Set(Object.keys(VisualIndexedImageStatusSchema.shape));
    for (const key of discoveryImageFlags) {
      expect(rescanImageKeys.has(key)).toBe(true);
    }

    const discoveryTargetCounts = Object.keys(ReferenceTargetSchema.shape).filter((key) =>
      key.endsWith('Count'),
    );
    const rescanTargetKeys = new Set(Object.keys(VisualIndexedTargetSummarySchema.shape));
    for (const key of discoveryTargetCounts) {
      expect(rescanTargetKeys.has(key)).toBe(true);
    }
  });
});
