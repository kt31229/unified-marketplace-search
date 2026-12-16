<#
.SYNOPSIS
Idempotent Windows setup script for the local Python 3.12 + PyTorch CUDA vision sidecar.

.DESCRIPTION
Installs uv via winget if missing, provisions an isolated Python 3.12 virtual environment
under %LOCALAPPDATA%\unified-marketplace-search\vision\venv (or $env:UMS_DATA_DIR\vision\venv)
without modifying system Python or PATH, installs PyTorch CUDA (cu128) and vision_sidecar
dependencies, pre-downloads BiRefNet, DINOv2-Large, EfficientLoFTR, and ALIKED weights into
hf-cache and torch-cache, and runs a CUDA self-check.
#>

[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'

function Resolve-DataDir {
  if ($env:UMS_DATA_DIR -and $env:UMS_DATA_DIR.Trim() -ne '') {
    return [System.IO.Path]::GetFullPath($env:UMS_DATA_DIR.Trim())
  }
  $localAppData = if ($env:LOCALAPPDATA -and $env:LOCALAPPDATA.Trim() -ne '') {
    $env:LOCALAPPDATA.Trim()
  } else {
    Join-Path $env:USERPROFILE 'AppData\Local'
  }
  return Join-Path $localAppData 'unified-marketplace-search'
}

$repoRoot = Split-Path -Parent $PSScriptRoot
$sidecarDir = Join-Path $repoRoot 'vision_sidecar'
if (-not (Test-Path (Join-Path $sidecarDir 'pyproject.toml'))) {
  throw "Could not find vision_sidecar/pyproject.toml at $sidecarDir"
}

$dataDir = Resolve-DataDir
$visionDir = Join-Path $dataDir 'vision'
$venvDir = Join-Path $visionDir 'venv'
$venvPython = Join-Path $venvDir 'Scripts\python.exe'
$hfCacheDir = Join-Path $visionDir 'hf-cache'
$torchCacheDir = Join-Path $visionDir 'torch-cache'

New-Item -ItemType Directory -Force -Path $visionDir | Out-Null
New-Item -ItemType Directory -Force -Path $hfCacheDir | Out-Null
New-Item -ItemType Directory -Force -Path $torchCacheDir | Out-Null

Write-Host "==> Vision data directory: $visionDir"

# 1. Ensure uv is available (install via winget if missing)
$uvCmd = Get-Command uv -ErrorAction SilentlyContinue
if (-not $uvCmd) {
  $candidatePaths = @(
    (Join-Path $env:LOCALAPPDATA 'Microsoft\WinGet\Links\uv.exe'),
    (Join-Path $env:USERPROFILE '.local\bin\uv.exe'),
    (Join-Path $env:USERPROFILE '.cargo\bin\uv.exe')
  )
  foreach ($candidate in $candidatePaths) {
    if (Test-Path $candidate) {
      $env:PATH = "$(Split-Path -Parent $candidate);$env:PATH"
      $uvCmd = Get-Command uv -ErrorAction SilentlyContinue
      break
    }
  }
}

if (-not $uvCmd) {
  Write-Host '==> Installing uv via winget...'
  winget install --id=astral-sh.uv -e --accept-source-agreements --accept-package-agreements
  if ($LASTEXITCODE -ne 0) {
    throw "winget install astral-sh.uv failed with exit code $LASTEXITCODE"
  }
  $wingetLinks = Join-Path $env:LOCALAPPDATA 'Microsoft\WinGet\Links'
  $localBin = Join-Path $env:USERPROFILE '.local\bin'
  $env:PATH = "$wingetLinks;$localBin;$env:PATH"
  $uvCmd = Get-Command uv -ErrorAction SilentlyContinue
  if (-not $uvCmd) {
    throw 'uv was installed but could not be located on PATH in this session. Please open a new terminal and re-run.'
  }
}

Write-Host "==> Using uv: $($uvCmd.Source)"

# 2. Provision isolated Python 3.12 virtual environment
Write-Host '==> Ensuring Python 3.12 is available in uv...'
& $uvCmd.Source python install 3.12
if ($LASTEXITCODE -ne 0) {
  throw "uv python install 3.12 failed with exit code $LASTEXITCODE"
}

if (-not (Test-Path $venvPython)) {
  Write-Host "==> Creating isolated venv at $venvDir..."
  & $uvCmd.Source venv --python 3.12 $venvDir
  if ($LASTEXITCODE -ne 0) {
    throw "uv venv creation failed with exit code $LASTEXITCODE"
  }
} else {
  Write-Host "==> Reusing existing venv at $venvDir"
}

# 3. Install PyTorch CUDA (cu128) + vision_sidecar dependencies
Write-Host '==> Installing PyTorch CUDA (cu128) wheels...'
& $uvCmd.Source pip install --python $venvPython --upgrade torch torchvision --index-url https://download.pytorch.org/whl/cu128
if ($LASTEXITCODE -ne 0) {
  throw "PyTorch CUDA installation failed with exit code $LASTEXITCODE"
}

Write-Host '==> Installing vision_sidecar package and dependencies...'
& $uvCmd.Source pip install --python $venvPython -e $sidecarDir
if ($LASTEXITCODE -ne 0) {
  throw "vision_sidecar installation failed with exit code $LASTEXITCODE"
}

# 4. Pre-download BiRefNet, DINOv2-Large, EfficientLoFTR, and ALIKED weights
Write-Host "==> Pre-downloading vision model weights into $hfCacheDir and $torchCacheDir..."
$env:HF_HOME = $hfCacheDir
$env:UMS_HF_CACHE_DIR = $hfCacheDir
$env:TORCH_HOME = $torchCacheDir

$downloadScript = @'
import os
import kornia.feature as KF
from transformers import (
    AutoImageProcessor,
    AutoModel,
    AutoModelForImageSegmentation,
    AutoModelForKeypointMatching,
)

cache_dir = os.environ["UMS_HF_CACHE_DIR"]
print("Caching ZhengPeng7/BiRefNet...")
AutoModelForImageSegmentation.from_pretrained("ZhengPeng7/BiRefNet", trust_remote_code=True, cache_dir=cache_dir)
print("Caching facebook/dinov2-with-registers-large...")
AutoImageProcessor.from_pretrained("facebook/dinov2-with-registers-large", cache_dir=cache_dir)
AutoModel.from_pretrained("facebook/dinov2-with-registers-large", cache_dir=cache_dir)
print("Caching zju-community/efficientloftr...")
AutoImageProcessor.from_pretrained("zju-community/efficientloftr", cache_dir=cache_dir)
AutoModelForKeypointMatching.from_pretrained("zju-community/efficientloftr", cache_dir=cache_dir)
print("Caching kornia ALIKED (aliked-n16) and LightGlue into TORCH_HOME...")
KF.ALIKED.from_pretrained("aliked-n16", max_num_keypoints=512, device="cpu")
KF.LightGlue(features="aliked")
print("Model weights cached successfully.")
'@

$downloadScript | & $venvPython -
if ($LASTEXITCODE -ne 0) {
  throw "Model pre-download failed with exit code $LASTEXITCODE"
}

# 5. CUDA & model forward-pass self-check
Write-Host '==> Running CUDA & model forward-pass self-check...'
$cudaCheckScript = @'
import os
import torch
from PIL import Image
from vision_sidecar.models import RealModelLoader

if not torch.cuda.is_available():
    raise SystemExit("CUDA is NOT available in the provisioned PyTorch environment.")

name = torch.cuda.get_device_name(0)
x = torch.randn((64, 64), device="cuda")
y = (x @ x.T).sum().item()
print(f"CUDA OK: {name} (torch {torch.__version__}, cuda {torch.version.cuda}, check={y:.2f})")

loader = RealModelLoader(hf_cache_dir=os.environ["UMS_HF_CACHE_DIR"])
sample = Image.new("RGB", (64, 64), (100, 140, 220))
mask = loader.predict_foreground_mask(sample)
patches = loader.extract_patch_embeddings(sample, mask)
kps, descs, _ = loader.extract_local_features(sample)
k0, k1, scores = loader.match_semi_dense("efficientloftr", sample, sample)
print(
    f"Model forward-pass OK: mask={mask.shape}, patches={patches.shape}, "
    f"aliked_kpts={len(kps)}, efficientloftr_matches={len(scores)}"
)
'@

$cudaCheckScript | & $venvPython -
if ($LASTEXITCODE -ne 0) {
  throw "CUDA self-check failed with exit code $LASTEXITCODE"
}

Write-Host '==> Vision sidecar setup complete.'
