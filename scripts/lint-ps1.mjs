import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const scriptsDir = path.resolve(process.cwd(), 'scripts');
const ps1Files = fs.existsSync(scriptsDir)
  ? fs
      .readdirSync(scriptsDir)
      .filter((name) => name.endsWith('.ps1'))
      .map((name) => path.join(scriptsDir, name))
  : [];

if (ps1Files.length === 0) {
  process.exit(0);
}

const psExe = process.platform === 'win32' ? 'powershell.exe' : 'pwsh';
const probe = spawnSync(psExe, ['-NoProfile', '-Command', '$PSVersionTable.PSVersion.ToString()'], {
  encoding: 'utf8',
  windowsHide: true,
});

if (probe.error || probe.status !== 0) {
  if (process.platform !== 'win32') {
    console.log(
      `Skipping PowerShell syntax check (${psExe} not available on ${process.platform}).`,
    );
    process.exit(0);
  }
  console.error(probe.error?.message ?? `Failed to launch ${psExe}`);
  process.exit(1);
}

const command = [
  '$files = $env:UMS_PS1_FILES | ConvertFrom-Json;',
  '$errors = $null; $tokens = $null; $failed = $false;',
  'foreach ($file in $files) {',
  '  [void][System.Management.Automation.Language.Parser]::ParseFile($file, [ref]$tokens, [ref]$errors);',
  '  if ($errors.Count -gt 0) {',
  '    $failed = $true;',
  '    foreach ($err in $errors) { [Console]::Error.WriteLine("$file`: $($err.ToString())") }',
  '  }',
  '}',
  'if ($failed) { exit 1 }',
].join(' ');

const result = spawnSync(psExe, ['-NoProfile', '-NonInteractive', '-Command', command], {
  encoding: 'utf8',
  windowsHide: true,
  env: {
    ...process.env,
    UMS_PS1_FILES: JSON.stringify(ps1Files),
  },
});

if (result.stdout) {
  process.stdout.write(result.stdout);
}
if (result.stderr) {
  process.stderr.write(result.stderr);
}

if (result.status !== 0) {
  process.exit(result.status ?? 1);
}

console.log(`Checked ${ps1Files.length} PowerShell script(s); no syntax errors.`);
