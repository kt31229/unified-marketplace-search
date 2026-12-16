"""Two-stage visual matching pipeline: Stage 1 (BiRefNet/DINOv2/CIELAB) and Stage 2 (local)."""

from __future__ import annotations

import base64
import io
import struct
from collections.abc import Callable, Sequence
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

STAGE1_FLOOR = 0.60
STAGE2_MAX_CANDIDATES = 5
STAGE2_MIN_TARGETS = 3
STAGE2_TARGET_LONG_SIDE = 576
MIN_RELIABLE_KPTS = 8
FULL_RELIABLE_KPTS = 64
REPETITION_SIM_LOW = 0.70
REPETITION_SIM_HIGH = 0.95

STAGE2_MATCH_CONF_THRESHOLD = 0.20
STAGE2_LOCAL_RADIUS = 0.25
STAGE2_MIN_LOCAL_NEIGHBORS = 2
STAGE2_TAU = 120.0
STAGE2_LOCAL_WEIGHT = 0.40
STAGE2_PAYLOAD_MAGIC = b"S2A1"
STAGE2_SEMIDENSE_PAYLOAD_MAGIC = b"S2C1"
STAGE2_MAX_CORRESPONDENCES = 1024


@dataclass
class EncodedFeatures:
    """Extracted foreground patch embeddings and CIELAB color histogram."""

    patch_features: np.ndarray
    lab_hist: np.ndarray
    is_swatch: bool
    masked: bool
    raw_mask: np.ndarray | None = None


@dataclass
class LocalFeatures:
    """Compact Stage 2 local keypoints, descriptors, and working image size (W, H)."""

    keypoints: np.ndarray
    descriptors: np.ndarray
    image_size: tuple[int, int]


@dataclass
class SemiDenseCrop:
    """Compact Stage 2 semi-dense foreground crop and optional foreground mask."""

    image: Image.Image
    mask: np.ndarray | None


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


def is_texture_filename(filename_or_path: str | None) -> bool:
    """Return True when the filename contains 'texture' (case-insensitive)."""
    if not filename_or_path:
        return False
    return "texture" in Path(filename_or_path).name.lower()


def prepare_stage2_crop(
    image: Image.Image,
    mask: np.ndarray | None,
    is_swatch: bool,
    target_long_side: int = STAGE2_TARGET_LONG_SIDE,
) -> tuple[Image.Image, np.ndarray | None]:
    """Crop tightly to foreground (unless swatch) and resize longest side to 512-640 px."""
    rgb = image.convert("RGB")

    def _resized_dims(w: int, h: int) -> tuple[int, int]:
        long_side = max(1, w, h)
        scale = target_long_side / float(long_side)
        return max(1, round(w * scale)), max(1, round(h * scale))

    if is_swatch or mask is None:
        new_w, new_h = _resized_dims(*rgb.size)
        return rgb.resize((new_w, new_h), Image.Resampling.BILINEAR), None

    fg = mask >= 0.5
    if np.any(fg):
        ys, xs = np.where(fg)
        x0, x1 = int(xs.min()), int(xs.max())
        y0, y1 = int(ys.min()), int(ys.max())
        rgb = rgb.crop((x0, y0, x1 + 1, y1 + 1))
        cropped_mask = mask[y0 : y1 + 1, x0 : x1 + 1]
    else:
        cropped_mask = mask

    new_w, new_h = _resized_dims(*rgb.size)
    resized_rgb = rgb.resize((new_w, new_h), Image.Resampling.BILINEAR)
    mask_u8 = (np.clip(cropped_mask, 0.0, 1.0) * 255).astype(np.uint8)
    resized_mask = (
        np.asarray(
            Image.fromarray(mask_u8).resize((new_w, new_h), Image.Resampling.BILINEAR),
            dtype=np.float32,
        )
        / 255.0
    )
    return resized_rgb, resized_mask


def _foreground_point_mask(points: np.ndarray, mask: np.ndarray) -> np.ndarray:
    """Return a boolean mask selecting 2D (x, y) points that land on mask >= 0.5."""
    h, w = mask.shape[:2]
    xs = np.clip(np.rint(points[:, 0]).astype(np.int32), 0, w - 1)
    ys = np.clip(np.rint(points[:, 1]).astype(np.int32), 0, h - 1)
    return mask[ys, xs] >= 0.5


def filter_keypoints_to_foreground(
    keypoints: np.ndarray,
    descriptors: np.ndarray,
    keypoint_scores: np.ndarray,
    mask: np.ndarray | None,
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Filter keypoints and descriptors strictly to foreground pixels (mask >= 0.5)."""
    if mask is None or len(keypoints) == 0:
        return keypoints, descriptors, keypoint_scores
    keep = _foreground_point_mask(keypoints, mask)
    return keypoints[keep], descriptors[keep], keypoint_scores[keep]


def filter_correspondences_to_foreground(
    kpts0: np.ndarray,
    kpts1: np.ndarray,
    scores: np.ndarray,
    mask0: np.ndarray | None,
    mask1: np.ndarray | None,
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Filter semi-dense correspondences strictly to foreground pixels (mask >= 0.5)."""
    if len(kpts0) == 0:
        return kpts0, kpts1, scores
    keep = np.ones((len(kpts0),), dtype=bool)
    if mask0 is not None:
        keep &= _foreground_point_mask(kpts0, mask0)
    if mask1 is not None:
        keep &= _foreground_point_mask(kpts1, mask1)
    return kpts0[keep], kpts1[keep], scores[keep]


def compute_reference_reliability(
    keypoints: np.ndarray,
    descriptors: np.ndarray,
    filename_or_path: str | None = None,
) -> float:
    """Compute per-Reference Image Stage 2 reliability weight r in [0, 1]."""
    if is_texture_filename(filename_or_path):
        return 0.0
    n = len(keypoints)
    if n <= MIN_RELIABLE_KPTS or descriptors.size == 0:
        return 0.0

    count_factor = float(
        np.clip((n - MIN_RELIABLE_KPTS) / (FULL_RELIABLE_KPTS - MIN_RELIABLE_KPTS), 0.0, 1.0)
    )
    desc = np.asarray(descriptors, dtype=np.float32)
    norms = np.linalg.norm(desc, axis=1, keepdims=True)
    desc = desc / np.where(norms > 1e-8, norms, 1.0)
    sim = desc @ desc.T
    np.fill_diagonal(sim, -1.0)
    k = min(5, n - 1)
    top_k = np.partition(sim, -k, axis=1)[:, -k:]
    rep_sim = float(np.mean(top_k))
    distinctiveness = float(
        np.clip(
            (REPETITION_SIM_HIGH - rep_sim) / (REPETITION_SIM_HIGH - REPETITION_SIM_LOW),
            0.0,
            1.0,
        )
    )
    return float(np.clip(count_factor * distinctiveness, 0.0, 1.0))


def select_stage2_candidates[T](
    ranked_items: Sequence[T],
    target_id_fn: Callable[[T], str],
    max_candidates: int = STAGE2_MAX_CANDIDATES,
    min_targets: int = STAGE2_MIN_TARGETS,
) -> list[T]:
    """Select up to max_candidates items while covering at least min_targets distinct targets."""
    if max_candidates <= 0 or not ranked_items:
        return []

    selected_indices: list[int] = []
    seen_targets: set[str] = set()
    target_cap = min(min_targets, max_candidates)

    for idx, item in enumerate(ranked_items):
        if len(selected_indices) >= target_cap:
            break
        tid = target_id_fn(item)
        if tid not in seen_targets:
            seen_targets.add(tid)
            selected_indices.append(idx)

    selected_set = set(selected_indices)
    for idx in range(len(ranked_items)):
        if len(selected_indices) >= max_candidates:
            break
        if idx not in selected_set:
            selected_indices.append(idx)
            selected_set.add(idx)

    return [ranked_items[idx] for idx in selected_indices]


def score_local_correspondences(
    query_keypoints: np.ndarray,
    ref_keypoints: np.ndarray,
    query_size: tuple[int, int],
    ref_size: tuple[int, int],
    matches: np.ndarray,
    scores: np.ndarray,
    *,
    conf_threshold: float = STAGE2_MATCH_CONF_THRESHOLD,
    local_radius: float = STAGE2_LOCAL_RADIUS,
    min_neighbors: int = STAGE2_MIN_LOCAL_NEIGHBORS,
    tau: float = STAGE2_TAU,
) -> tuple[float, int]:
    """Score non-rigid locally-consistent correspondences via 1 - exp(-effective_matches / tau)."""
    if len(matches) == 0 or len(scores) == 0:
        return 0.0, 0

    valid_mask = (
        (scores >= conf_threshold)
        & (matches[:, 0] >= 0)
        & (matches[:, 0] < len(query_keypoints))
        & (matches[:, 1] >= 0)
        & (matches[:, 1] < len(ref_keypoints))
    )
    filtered_matches = matches[valid_mask]
    filtered_scores = scores[valid_mask]
    if len(filtered_matches) < min_neighbors + 1:
        return 0.0, 0

    q_pts = query_keypoints[filtered_matches[:, 0]].astype(np.float32) / float(
        max(1, query_size[0], query_size[1])
    )
    r_pts = ref_keypoints[filtered_matches[:, 1]].astype(np.float32) / float(
        max(1, ref_size[0], ref_size[1])
    )

    dq = np.linalg.norm(q_pts[:, None, :] - q_pts[None, :, :], axis=-1)
    dr = np.linalg.norm(r_pts[:, None, :] - r_pts[None, :, :], axis=-1)
    consistent = (dq <= local_radius) & (dr <= local_radius)
    np.fill_diagonal(consistent, False)

    neighbor_counts = np.sum(consistent, axis=1)
    surviving = neighbor_counts >= min_neighbors
    match_count = int(np.sum(surviving))
    if match_count == 0:
        return 0.0, 0

    effective_matches = float(np.sum(filtered_scores[surviving]))
    local_score = float(np.clip(1.0 - np.exp(-effective_matches / max(tau, 1e-6)), 0.0, 1.0))
    return local_score, match_count


def blend_stage2_score(
    stage1_score: float,
    local_score: float,
    reliability: float,
    w_local: float = STAGE2_LOCAL_WEIGHT,
) -> float:
    """Blend Stage 1 and Stage 2 scores using reference-aware weight w_eff = w_local * r."""
    w_eff = float(np.clip(w_local * reliability, 0.0, 1.0))
    return float(np.clip((1.0 - w_eff) * stage1_score + w_eff * local_score, 0.0, 1.0))


def encode_stage2_payload(local_features: LocalFeatures) -> str:
    """Serialize compact float16 Stage 2 keypoints/descriptors into a base64 binary blob."""
    kps = np.asarray(local_features.keypoints, dtype=np.float16).reshape(-1, 2)
    descs = np.asarray(local_features.descriptors, dtype=np.float16)
    if descs.ndim != 2:
        descs = descs.reshape(len(kps), 0)
    w, h = local_features.image_size
    n = int(kps.shape[0])
    d = int(descs.shape[1]) if n > 0 else 0
    header = struct.pack("<HHII", max(0, int(w)), max(0, int(h)), n, d)
    raw = STAGE2_PAYLOAD_MAGIC + header + kps.tobytes() + descs.tobytes()
    return base64.b64encode(raw).decode("ascii")


def decode_stage2_payload(payload_b64: str) -> LocalFeatures | None:
    """Deserialize a base64 Stage 2 payload into LocalFeatures, or None if invalid."""
    try:
        raw = base64.b64decode(payload_b64, validate=True)
        header_size = len(STAGE2_PAYLOAD_MAGIC) + 12
        if len(raw) < header_size or raw[: len(STAGE2_PAYLOAD_MAGIC)] != STAGE2_PAYLOAD_MAGIC:
            return None
        w, h, n, d = struct.unpack("<HHII", raw[len(STAGE2_PAYLOAD_MAGIC) : header_size])
        kp_bytes = n * 2 * 2
        desc_bytes = n * d * 2
        if len(raw) != header_size + kp_bytes + desc_bytes:
            return None
        offset = header_size
        kps = (
            np.frombuffer(raw[offset : offset + kp_bytes], dtype=np.float16)
            .reshape(n, 2)
            .astype(np.float32)
        )
        offset += kp_bytes
        descs = (
            np.frombuffer(raw[offset : offset + desc_bytes], dtype=np.float16)
            .reshape(n, d)
            .astype(np.float32)
        )
        return LocalFeatures(keypoints=kps, descriptors=descs, image_size=(int(w), int(h)))
    except Exception:
        return None


def encode_semi_dense_crop_bytes(crop: SemiDenseCrop) -> bytes:
    """Serialize a SemiDenseCrop (JPEG RGB + optional 1-bit PNG mask) into S2C1 binary bytes."""
    rgb = crop.image.convert("RGB")
    img_buf = io.BytesIO()
    rgb.save(img_buf, format="JPEG", quality=85)
    img_bytes = img_buf.getvalue()

    mask_bytes = b""
    if crop.mask is not None:
        mask_u8 = (crop.mask >= 0.5).astype(np.uint8) * 255
        mask_buf = io.BytesIO()
        Image.fromarray(mask_u8, mode="L").save(mask_buf, format="PNG")
        mask_bytes = mask_buf.getvalue()

    w, h = rgb.size
    header = struct.pack("<HHII", max(0, int(w)), max(0, int(h)), len(img_bytes), len(mask_bytes))
    return STAGE2_SEMIDENSE_PAYLOAD_MAGIC + header + img_bytes + mask_bytes


def decode_semi_dense_crop_bytes(raw: bytes) -> SemiDenseCrop | None:
    """Deserialize S2C1 binary bytes into a SemiDenseCrop, or None if invalid."""
    try:
        magic_len = len(STAGE2_SEMIDENSE_PAYLOAD_MAGIC)
        header_size = magic_len + 12
        if len(raw) < header_size or raw[:magic_len] != STAGE2_SEMIDENSE_PAYLOAD_MAGIC:
            return None
        _w, _h, img_len, mask_len = struct.unpack("<HHII", raw[magic_len:header_size])
        if len(raw) != header_size + img_len + mask_len:
            return None
        offset = header_size
        with Image.open(io.BytesIO(raw[offset : offset + img_len])) as img:
            rgb = img.convert("RGB").copy()
        offset += img_len
        mask: np.ndarray | None = None
        if mask_len > 0:
            with Image.open(io.BytesIO(raw[offset : offset + mask_len])) as mask_img:
                mask = np.asarray(mask_img.convert("L"), dtype=np.float32) / 255.0
        return SemiDenseCrop(image=rgb, mask=mask)
    except Exception:
        return None


def encode_semi_dense_payload(crop: SemiDenseCrop) -> str:
    """Encode a SemiDenseCrop as a base64 S2C1 session-cache payload."""
    return base64.b64encode(encode_semi_dense_crop_bytes(crop)).decode("ascii")


def decode_semi_dense_payload(payload_b64: str) -> SemiDenseCrop | None:
    """Decode a base64 S2C1 payload into SemiDenseCrop, or None if invalid."""
    try:
        raw = base64.b64decode(payload_b64, validate=True)
        return decode_semi_dense_crop_bytes(raw)
    except Exception:
        return None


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
    """Two-stage local visual matching pipeline (Stage 1 global/patch+color, Stage 2 local)."""

    def __init__(self, model_loader: VisionModels) -> None:
        self.model_loader = model_loader

    def encode_image(
        self, image: Image.Image, filename_or_path: str | None = None
    ) -> EncodedFeatures:
        """Run Stage 1 encoding: BiRefNet masking (or swatch bypass), DINOv2, and CIELAB."""
        rgb = image.convert("RGB")
        bypass_mask = is_swatch_filename(filename_or_path)
        raw_mask: np.ndarray | None = None
        if not bypass_mask:
            raw_mask = self.model_loader.predict_foreground_mask(rgb)
            bypass_mask = should_bypass_mask(raw_mask, filename_or_path)

        if bypass_mask:
            patches = self.model_loader.extract_patch_embeddings(rgb, None)
            lab_hist = compute_lab_histogram(rgb, None)
            return EncodedFeatures(
                patch_features=patches,
                lab_hist=lab_hist,
                is_swatch=True,
                masked=False,
                raw_mask=None,
            )

        patches = self.model_loader.extract_patch_embeddings(rgb, raw_mask)
        lab_hist = compute_lab_histogram(rgb, raw_mask)
        return EncodedFeatures(
            patch_features=patches,
            lab_hist=lab_hist,
            is_swatch=False,
            masked=True,
            raw_mask=raw_mask,
        )

    def extract_stage2_features(
        self, image: Image.Image, mask: np.ndarray | None, is_swatch: bool
    ) -> LocalFeatures:
        """Extract foreground-cropped, mask-filtered Stage 2 local keypoints and descriptors."""
        cropped_img, cropped_mask = prepare_stage2_crop(image, mask, is_swatch)
        kps, descs, kp_scores = self.model_loader.extract_local_features(cropped_img)
        kps, descs, _ = filter_keypoints_to_foreground(kps, descs, kp_scores, cropped_mask)
        return LocalFeatures(
            keypoints=np.asarray(kps, dtype=np.float32),
            descriptors=np.asarray(descs, dtype=np.float32),
            image_size=cropped_img.size,
        )

    def score_stage2_pair(
        self,
        query_local: LocalFeatures,
        ref_local: LocalFeatures,
        *,
        tau: float = STAGE2_TAU,
    ) -> tuple[float, int]:
        """Match local features and compute non-rigid local correspondence score and count."""
        matches, scores = self.model_loader.match_local_features(
            query_local.keypoints,
            query_local.descriptors,
            query_local.image_size,
            ref_local.keypoints,
            ref_local.descriptors,
            ref_local.image_size,
        )
        return score_local_correspondences(
            query_local.keypoints,
            ref_local.keypoints,
            query_local.image_size,
            ref_local.image_size,
            matches,
            scores,
            tau=tau,
        )

    def extract_semi_dense_crop(
        self, image: Image.Image, mask: np.ndarray | None, is_swatch: bool
    ) -> SemiDenseCrop:
        """Prepare foreground-cropped image and mask for semi-dense matching."""
        cropped_img, cropped_mask = prepare_stage2_crop(image, mask, is_swatch)
        return SemiDenseCrop(image=cropped_img, mask=cropped_mask)

    def score_semi_dense_pair(
        self,
        matcher: str,
        query_crop: SemiDenseCrop,
        ref_crop: SemiDenseCrop,
        *,
        tau: float = STAGE2_TAU,
    ) -> tuple[float, int]:
        """Match semi-dense crops, filter to foreground, and score local consistency."""
        kpts0, kpts1, scores = self.model_loader.match_semi_dense(
            matcher, query_crop.image, ref_crop.image
        )
        kpts0, kpts1, scores = filter_correspondences_to_foreground(
            kpts0, kpts1, scores, query_crop.mask, ref_crop.mask
        )
        if len(scores) == 0:
            return 0.0, 0
        conf_mask = scores >= STAGE2_MATCH_CONF_THRESHOLD
        kpts0 = kpts0[conf_mask]
        kpts1 = kpts1[conf_mask]
        scores = scores[conf_mask]
        if len(scores) > STAGE2_MAX_CORRESPONDENCES:
            top_idx = np.argpartition(scores, -STAGE2_MAX_CORRESPONDENCES)[
                -STAGE2_MAX_CORRESPONDENCES:
            ]
            kpts0 = kpts0[top_idx]
            kpts1 = kpts1[top_idx]
            scores = scores[top_idx]
        idx = np.arange(len(kpts0), dtype=np.int32)
        matches = np.column_stack([idx, idx]) if len(idx) > 0 else np.zeros((0, 2), dtype=np.int32)
        return score_local_correspondences(
            kpts0,
            kpts1,
            query_crop.image.size,
            ref_crop.image.size,
            matches,
            scores,
            tau=tau,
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
        combined = float(np.clip(PATCH_WEIGHT * patch_score + COLOR_WEIGHT * color_score, 0.0, 1.0))
        return combined, patch_score, color_score
