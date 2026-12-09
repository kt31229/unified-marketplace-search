import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function getProvisionedVenvPython() {
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local');
    return path.join(
      localAppData,
      'unified-marketplace-search',
      'vision',
      'venv',
      'Scripts',
      'python.exe',
    );
  }
  const xdgDataHome = process.env.XDG_DATA_HOME ?? path.join(os.homedir(), '.local', 'share');
  return path.join(xdgDataHome, 'unified-marketplace-search', 'vision', 'venv', 'bin', 'python');
}

function hasPytest(pythonPath) {
  if (!fs.existsSync(pythonPath)) {
    return false;
  }
  const probe = spawnSync(pythonPath, ['-m', 'pytest', '--version'], { stdio: 'ignore' });
  return probe.status === 0;
}

const venvPython = getProvisionedVenvPython();
const pytestArgs = ['vision_sidecar/tests'];

if (hasPytest(venvPython)) {
  const result = spawnSync(venvPython, ['-m', 'pytest', ...pytestArgs], { stdio: 'inherit' });
  process.exit(result.status ?? 1);
}

const uvArgs = [
  'run',
  '--no-project',
  '--with',
  'fastapi',
  '--with',
  'uvicorn',
  '--with',
  'pillow',
  '--with',
  'numpy',
  '--with',
  'pydantic',
  '--with',
  'pytest',
  '--with',
  'httpx',
  'pytest',
  ...pytestArgs,
];

const uvResult = spawnSync('uv', uvArgs, { stdio: 'inherit' });
if (uvResult.error) {
  console.error(
    'Failed to run vision_sidecar tests: neither a venv with pytest nor `uv` was found.',
    uvResult.error.message,
  );
  process.exit(1);
}
process.exit(uvResult.status ?? 1);
