import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

function collectTsxFiles(dir: string): string[] {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectTsxFiles(fullPath));
    } else if (entry.isFile() && entry.name.endsWith('.tsx')) {
      files.push(fullPath);
    }
  }
  return files;
}

describe('popover anchor guardrail', () => {
  it('requires explicit anchorName and positionAnchor whenever .showPopover() is called', () => {
    const clientRoot = path.resolve('src/client');
    const tsxFiles = collectTsxFiles(clientRoot);
    const violations: string[] = [];

    for (const filePath of tsxFiles) {
      const source = fs.readFileSync(filePath, 'utf8');
      if (!source.includes('.showPopover(') || !source.includes('interestfor')) {
        continue;
      }
      if (!source.includes('anchorName') || !source.includes('positionAnchor')) {
        violations.push(path.relative(process.cwd(), filePath));
      }
    }

    expect(violations).toEqual([]);
  });
});
