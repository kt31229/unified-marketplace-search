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

function hasModule(pythonPath, moduleName) {
  if (!fs.existsSync(pythonPath)) {
    return false;
  }
  const probe = spawnSync(pythonPath, ['-m', moduleName, '--version'], { stdio: 'ignore' });
  return probe.status === 0;
}

function runRuff(pythonPath, ruffArgs, actionLabel) {
  if (hasModule(pythonPath, 'ruff')) {
    const result = spawnSync(pythonPath, ['-m', 'ruff', ...ruffArgs], { stdio: 'inherit' });
    return result.status ?? 1;
  }
  const uvResult = spawnSync('uv', ['run', '--no-project', '--with', 'ruff', 'ruff', ...ruffArgs], {
    stdio: 'inherit',
  });
  if (uvResult.error) {
    console.error(
      `Failed to run vision_sidecar ${actionLabel}: neither a venv with ruff nor \`uv\` was found.`,
      uvResult.error.message,
    );
    return 1;
  }
  return uvResult.status ?? 1;
}

function runRuffFormat(pythonPath) {
  const formatStatus = runRuff(
    pythonPath,
    ['format', '--config', 'vision_sidecar/pyproject.toml', 'vision_sidecar'],
    'format',
  );
  if (formatStatus !== 0) {
    return formatStatus;
  }
  return runRuff(
    pythonPath,
    ['check', '--fix', '--config', 'vision_sidecar/pyproject.toml', 'vision_sidecar'],
    'lint-fix',
  );
}

function runRuffCheck(pythonPath) {
  const checkStatus = runRuff(
    pythonPath,
    ['check', '--config', 'vision_sidecar/pyproject.toml', 'vision_sidecar'],
    'lint',
  );
  if (checkStatus !== 0) {
    return checkStatus;
  }
  return runRuff(
    pythonPath,
    ['format', '--check', '--config', 'vision_sidecar/pyproject.toml', 'vision_sidecar'],
    'format-check',
  );
}

const MYPY_TARGETS = [
  'vision_sidecar/models.py',
  'vision_sidecar/pipeline.py',
  'vision_sidecar/index_store.py',
  'vision_sidecar/app.py',
];

function runMypyCheck(pythonPath) {
  const mypyArgs = ['--config-file', 'vision_sidecar/pyproject.toml', ...MYPY_TARGETS];
  if (hasModule(pythonPath, 'mypy')) {
    const result = spawnSync(pythonPath, ['-m', 'mypy', ...mypyArgs], { stdio: 'inherit' });
    return result.status ?? 1;
  }
  const uvResult = spawnSync(
    'uv',
    [
      'run',
      '--no-project',
      '--with',
      'mypy',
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
      'mypy',
      ...mypyArgs,
    ],
    { stdio: 'inherit' },
  );
  if (uvResult.error) {
    console.error(
      'Failed to run vision_sidecar typecheck: neither a venv with mypy nor `uv` was found.',
      uvResult.error.message,
    );
    return 1;
  }
  return uvResult.status ?? 1;
}

const formatOnly = process.argv.includes('--format');
const lintOnly = process.argv.includes('--lint-only');
const venvPython = getProvisionedVenvPython();

if (formatOnly) {
  process.exit(runRuffFormat(venvPython));
}

const lintStatus = runRuffCheck(venvPython);
if (lintStatus !== 0) {
  process.exit(lintStatus);
}
const mypyStatus = runMypyCheck(venvPython);
if (mypyStatus !== 0 || lintOnly) {
  process.exit(mypyStatus);
}

const pytestArgs = ['vision_sidecar/tests'];

if (hasModule(venvPython, 'pytest')) {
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
