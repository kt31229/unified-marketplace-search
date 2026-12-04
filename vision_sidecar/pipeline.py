"""Three-stage local visual matching pipeline: BiRefNet masking, DINOv2 MaxSim, CIELAB color."""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path

import numpy as np
from PIL import Image

from vision_sidecar.models import VisionModels

PATCH_WEIGHT = 0.85
COLOR_WEIGHT = 0.15
AUTO_SWATCH_COVERAGE_THRESHOLD = 0.85
EDGE_TOUCH_COVERAGE_THRESHOLD = 0.65
EDGE_TOUCH_FRACTION = 0.65


@dataclass
class EncodedFeatures:
    """Extracted foreground patch embeddings and CIELAB color histogram."""

    patch_features: np.ndarray
    lab_hist: np.ndarray
    is_swatch: bool
    masked: bool


def rgb_to_lab(rgb_uint8: np.ndarray) -> np.ndarray:
    """Convert [..., 3] uint8 sRGB image pixels to CIELAB (L*, a*, b*) using D65 illuminant."""
    srgb = rgb_uint8.astype(np.float32) / 255.0
    linear = np.where(
        srgb <= 0.04045,
        srgb / 12.92,
        ((srgb + 0.055) / 1.055) ** 2.4,
    )
    # sRGB to CIE XYZ (D65)
    matrix = np.array(
        [
            [0.4124564, 0.3575761, 0.1804375],
            [0.2126729, 0.7151522, 0.0721750],
            [0.0193339, 0.1191920, 0.9503041],
        ],
        dtype=np.float32,
    )
    xyz = linear @ matrix.T
    # Normalize by D65 white point
    xyz_ref = np.array([0.95047, 1.00000, 1.08883], dtype=np.float32)
    xyz_scaled = xyz / xyz_ref

    epsilon = 216.0 / 24389.0
    kappa = 24389.0 / 27.0
    f_xyz = np.where(
        xyz_scaled > epsilon,
        np.cbrt(np.maximum(xyz_scaled, 0.0)),
        (kappa * xyz_scaled + 16.0) / 116.0,
    )
    l_star = 116.0 * f_xyz[..., 1] - 16.0
    a_star = 500.0 * (f_xyz[..., 0] - f_xyz[..., 1])
    b_star = 200.0 * (f_xyz[..., 1] - f_xyz[..., 2])
    return np.stack([l_star, a_star, b_star], axis=-1).astype(np.float32)


def compute_lab_histogram(image: Image.Image, mask: np.ndarray | None = None) -> np.ndarray:
    """Compute an L1-normalized 8x8x8 (512-bin) CIELAB histogram over foreground pixels."""
    rgb = np.asarray(image.convert("RGB"), dtype=np.uint8)
    if mask is not None and np.any(mask >= 0.5):
        fg_pixels = rgb[mask >= 0.5]
    else:
        fg_pixels = rgb.reshape(-1, 3)

    lab = rgb_to_lab(fg_pixels)
    l_bin = np.clip((lab[:, 0] / 100.0 * 8.0).astype(np.int32), 0, 7)
    a_bin = np.clip(((lab[:, 1] + 128.0) / 256.0 * 8.0).astype(np.int32), 0, 7)
    b_bin = np.clip(((lab[:, 2] + 128.0) / 256.0 * 8.0).astype(np.int32), 0, 7)

    flat_bins = (l_bin * 64) + (a_bin * 8) + b_bin
    hist = np.bincount(flat_bins, minlength=512).astype(np.float32)
    total = float(np.sum(hist))
    if total > 0:
        hist /= total
    return hist


def compute_patch_maxsim(query_patches: np.ndarray, ref_patches: np.ndarray) -> float:
    """Compute top-k MaxSim cosine similarity in [0, 1] between two L2-normalized patch sets."""
    if query_patches.size == 0 or ref_patches.size == 0:
        return 0.0
    sim_matrix = np.clip(query_patches @ ref_patches.T, 0.0, 1.0)
    # For each reference patch, find best matching query patch, then average top-k
    ref_max = np.max(sim_matrix, axis=0)
    k = max(1, min(len(ref_max), max(8, len(ref_max) // 2)))
    top_k = np.sort(ref_max)[-k:]
    return float(np.clip(np.mean(top_k), 0.0, 1.0))


def compute_color_similarity(hist_a: np.ndarray, hist_b: np.ndarray) -> float:
    """Compute Bhattacharyya coefficient in [0, 1] between two L1-normalized CIELAB histograms."""
    if hist_a.size == 0 or hist_b.size == 0:
        return 0.0
    sim = float(np.sum(np.sqrt(np.maximum(hist_a, 0.0) * np.maximum(hist_b, 0.0))))
    return float(np.clip(sim, 0.0, 1.0))


def is_swatch_filename(filename_or_path: str | None) -> bool:
    """Return True when the filename contains 'swatch' (case-insensitive)."""
    if not filename_or_path:
        return False
    return "swatch" in Path(filename_or_path).name.lower()


def should_bypass_mask(mask: np.ndarray, filename_or_path: str | None = None) -> bool:
    """Determine whether foreground masking should be bypassed (swatch override or full-frame)."""
    if is_swatch_filename(filename_or_path):
        return True
    fg = mask >= 0.5
    coverage = float(np.mean(fg))
    if coverage >= AUTO_SWATCH_COVERAGE_THRESHOLD:
        return True
    if coverage >= EDGE_TOUCH_COVERAGE_THRESHOLD:
        top = float(np.mean(fg[0, :]))
        bottom = float(np.mean(fg[-1, :]))
        left = float(np.mean(fg[:, 0]))
        right = float(np.mean(fg[:, -1]))
        if min(top, bottom, left, right) >= EDGE_TOUCH_FRACTION:
            return True
    return False


class VisionPipeline:
    """Three-stage local visual matching pipeline."""

    def __init__(self, model_loader: VisionModels) -> None:
        self.model_loader = model_loader

    def encode_image(
        self, image: Image.Image, filename_or_path: str | None = None
    ) -> EncodedFeatures:
        """Run Stage 1 (masking/swatch bypass), Stage 2 (DINOv2 patches), Stage 3 (CIELAB hist)."""
        rgb = image.convert("RGB")
        if is_swatch_filename(filename_or_path):
            w, h = rgb.size
            full_mask = np.ones((h, w), dtype=np.float32)
            patches = self.model_loader.extract_patch_embeddings(rgb, None)
            lab_hist = compute_lab_histogram(rgb, full_mask)
            return EncodedFeatures(
                patch_features=patches,
                lab_hist=lab_hist,
                is_swatch=True,
                masked=False,
            )

        raw_mask = self.model_loader.predict_foreground_mask(rgb)
        if should_bypass_mask(raw_mask, filename_or_path):
            w, h = rgb.size
            full_mask = np.ones((h, w), dtype=np.float32)
            patches = self.model_loader.extract_patch_embeddings(rgb, None)
            lab_hist = compute_lab_histogram(rgb, full_mask)
            return EncodedFeatures(
                patch_features=patches,
                lab_hist=lab_hist,
                is_swatch=True,
                masked=False,
            )

        patches = self.model_loader.extract_patch_embeddings(rgb, raw_mask)
        lab_hist = compute_lab_histogram(rgb, raw_mask)
        return EncodedFeatures(
            patch_features=patches,
            lab_hist=lab_hist,
            is_swatch=False,
            masked=True,
        )

    def score_pair(
        self,
        query_patches: np.ndarray,
        query_lab_hist: np.ndarray,
        ref_patches: np.ndarray,
        ref_lab_hist: np.ndarray,
    ) -> tuple[float, float, float]:
        """Return (combined_score, patch_score, color_score) all in [0, 1]."""
        patch_score = compute_patch_maxsim(query_patches, ref_patches)
        color_score = compute_color_similarity(query_lab_hist, ref_lab_hist)
        combined = float(
            np.clip(PATCH_WEIGHT * patch_score + COLOR_WEIGHT * color_score, 0.0, 1.0)
        )
        return combined, patch_score, color_score
