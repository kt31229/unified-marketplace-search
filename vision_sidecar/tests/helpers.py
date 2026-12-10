"""Shared deterministic model loader stubs and image helpers for vision_sidecar tests."""

from __future__ import annotations

import base64
import io
from pathlib import Path

import numpy as np
from PIL import Image


class StubModelLoader:
    """Deterministic lightweight stub replacing BiRefNet, DINOv2, and Stage 2 matchers in tests."""

    def __init__(self, *, cuda_available: bool = False, gpu_name: str | None = None) -> None:
        self.device = "cuda" if cuda_available else "cpu"
        self.gpu_name = gpu_name
        self.cuda_available = cuda_available
        self.models_loaded = True
        self.mask_calls = 0
        self.embed_calls = 0
        self.local_extract_calls = 0
        self.local_match_calls = 0
        self.last_local_crop_sizes: list[tuple[int, int]] = []
        self.include_background_keypoints = False
        self.peak_vram_mb: float | None = 1420.5 if cuda_available else None
        self.semi_dense_match_calls = 0
        self.last_semi_dense_matchers: list[str] = []
        self.last_semi_dense_crop_sizes: list[tuple[tuple[int, int], tuple[int, int]]] = []

    def ensure_loaded(self) -> None:
        self.models_loaded = True

    def get_status(self) -> dict[str, object]:
        return {
            "status": "ready",
            "device": self.device,
            "gpuName": self.gpu_name,
            "cudaAvailable": self.cuda_available,
            "modelsLoaded": self.models_loaded,
            "errorMessage": None,
        }

    def predict_foreground_mask(self, image: Image.Image) -> np.ndarray:
        """Return a centered foreground mask unless the image is a full-frame pattern."""
        self.mask_calls += 1
        arr = np.asarray(image.convert("RGB"), dtype=np.float32)
        h, w, _ = arr.shape
        top_std = float(np.std(arr[0, :, :]))
        if top_std > 15.0:
            return np.ones((h, w), dtype=np.float32)
        mask = np.zeros((h, w), dtype=np.float32)
        mask[h // 4 : (3 * h) // 4, w // 4 : (3 * w) // 4] = 1.0
        return mask

    def extract_patch_embeddings(
        self, image: Image.Image, mask: np.ndarray | None = None
    ) -> np.ndarray:
        """Encode image RGB mean/quadrant signature into L2-normalized patches."""
        self.embed_calls += 1
        arr = np.asarray(image.convert("RGB"), dtype=np.float32) / 255.0
        if mask is not None and np.any(mask >= 0.5):
            fg = arr[mask >= 0.5]
        else:
            fg = arr.reshape(-1, 3)

        mean_rgb = np.mean(fg, axis=0)
        patches = []
        for idx in range(8):
            vec = np.array(
                [
                    mean_rgb[0],
                    mean_rgb[1],
                    mean_rgb[2],
                    float((idx % 2) * 0.05),
                    float(((idx // 2) % 2) * 0.05),
                    0.1,
                ],
                dtype=np.float32,
            )
            norm = np.linalg.norm(vec)
            patches.append(vec / (norm if norm > 0 else 1.0))
        return np.stack(patches, axis=0)

    def _extract_stub_local_features(
        self, image: Image.Image
    ) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
        w, h = image.size
        arr = np.asarray(image.convert("RGB"), dtype=np.float32)

        if float(np.std(arr)) < 5.0:
            return (
                np.zeros((0, 2), dtype=np.float32),
                np.zeros((0, 8), dtype=np.float32),
                np.zeros((0,), dtype=np.float32),
            )

        kps: list[list[float]] = []
        descs: list[np.ndarray] = []
        scores: list[float] = []

        xs = np.linspace(0.1 * w, 0.9 * w, 8)
        ys = np.linspace(0.1 * h, 0.9 * h, 8)
        is_repetitive = float(np.std(arr[..., 0] - arr[..., 1])) < 2.0

        if self.include_background_keypoints:
            for bx, by in [(2.0, 2.0), (w - 3.0, 2.0), (2.0, h - 3.0), (w - 3.0, h - 3.0)]:
                kps.append([bx, by])
                vec = np.array([1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0], dtype=np.float32)
                descs.append(vec)
                scores.append(0.95)

        for yi, y in enumerate(ys):
            for xi, x in enumerate(xs):
                ix = int(np.clip(round(x), 0, w - 1))
                iy = int(np.clip(round(y), 0, h - 1))
                rgb = arr[iy, ix] / 255.0
                if is_repetitive:
                    vec = np.array(
                        [1.0, 0.2, 0.1, 0.05, 0.0, 0.0, 0.0, 0.0],
                        dtype=np.float32,
                    )
                else:
                    idx = yi * 8 + xi + 1
                    vec = np.array(
                        [
                            rgb[0] - 0.5,
                            rgb[1] - 0.5,
                            rgb[2] - 0.5,
                            np.sin(idx * 1.7),
                            np.cos(idx * 2.3),
                            np.sin(idx * 3.1),
                            np.cos(idx * 4.7),
                            np.sin(idx * 5.9),
                        ],
                        dtype=np.float32,
                    )
                norm = float(np.linalg.norm(vec))
                kps.append([float(x), float(y)])
                descs.append(vec / (norm if norm > 0 else 1.0))
                scores.append(0.85)

        return (
            np.asarray(kps, dtype=np.float32),
            np.asarray(descs, dtype=np.float32),
            np.asarray(scores, dtype=np.float32),
        )

    def extract_local_features(
        self, image: Image.Image
    ) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
        """Deterministic stub ALIKED extractor driven by image texture/motif."""
        self.local_extract_calls += 1
        self.last_local_crop_sizes.append(image.size)
        return self._extract_stub_local_features(image)

    def match_local_features(
        self,
        query_keypoints: np.ndarray,
        query_descriptors: np.ndarray,
        query_size: tuple[int, int],
        ref_keypoints: np.ndarray,
        ref_descriptors: np.ndarray,
        ref_size: tuple[int, int],
    ) -> tuple[np.ndarray, np.ndarray]:
        """Mutual nearest-neighbor cosine stub matcher mimicking LightGlue."""
        self.local_match_calls += 1
        if len(query_keypoints) == 0 or len(ref_keypoints) == 0:
            return np.zeros((0, 2), dtype=np.int32), np.zeros((0,), dtype=np.float32)

        sim = query_descriptors @ ref_descriptors.T
        best_q_to_r = np.argmax(sim, axis=1)
        best_r_to_q = np.argmax(sim, axis=0)
        matches = []
        scores = []
        for qi, ri in enumerate(best_q_to_r):
            if best_r_to_q[ri] == qi:
                conf = float(np.clip(sim[qi, ri], 0.0, 1.0))
                matches.append([qi, int(ri)])
                scores.append(conf)
        if not matches:
            return np.zeros((0, 2), dtype=np.int32), np.zeros((0,), dtype=np.float32)
        return np.asarray(matches, dtype=np.int32), np.asarray(scores, dtype=np.float32)

    def match_semi_dense(
        self,
        matcher: str,
        query_image: Image.Image,
        ref_image: Image.Image,
    ) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
        """Deterministic stub semi-dense matcher mimicking LoFTR / EfficientLoFTR."""
        self.semi_dense_match_calls += 1
        self.last_semi_dense_matchers.append(matcher)
        self.last_semi_dense_crop_sizes.append((query_image.size, ref_image.size))

        qkps, qdescs, _ = self._extract_stub_local_features(query_image)
        rkps, rdescs, _ = self._extract_stub_local_features(ref_image)
        if len(qkps) == 0 or len(rkps) == 0:
            return (
                np.zeros((0, 2), dtype=np.float32),
                np.zeros((0, 2), dtype=np.float32),
                np.zeros((0,), dtype=np.float32),
            )

        sim = qdescs @ rdescs.T
        best_q_to_r = np.argmax(sim, axis=1)
        best_r_to_q = np.argmax(sim, axis=0)
        pts0: list[np.ndarray] = []
        pts1: list[np.ndarray] = []
        scores: list[float] = []
        for qi, ri in enumerate(best_q_to_r):
            if best_r_to_q[ri] == qi:
                conf = float(np.clip(sim[qi, ri], 0.0, 1.0))
                pts0.append(qkps[qi])
                pts1.append(rkps[ri])
                scores.append(conf)
        if not pts0:
            return (
                np.zeros((0, 2), dtype=np.float32),
                np.zeros((0, 2), dtype=np.float32),
                np.zeros((0,), dtype=np.float32),
            )
        return (
            np.asarray(pts0, dtype=np.float32),
            np.asarray(pts1, dtype=np.float32),
            np.asarray(scores, dtype=np.float32),
        )

    def reset_peak_vram(self) -> None:
        return None

    def get_peak_vram_mb(self) -> float | None:
        return self.peak_vram_mb if self.cuda_available else None


class DiamondMaskStubLoader(StubModelLoader):
    """Stub loader producing a centered diamond mask so bbox corners are background."""

    def predict_foreground_mask(self, image: Image.Image) -> np.ndarray:
        self.mask_calls += 1
        h, w = image.size[1], image.size[0]
        yy, xx = np.ogrid[:h, :w]
        dist = np.abs(xx - w / 2.0) / (w / 4.0) + np.abs(yy - h / 2.0) / (h / 4.0)
        return (dist <= 1.0).astype(np.float32)


def make_solid_png(
    path: Path, color: tuple[int, int, int], size: tuple[int, int] = (32, 32)
) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    img = Image.new("RGB", size, color)
    img.save(path, format="PNG")


def make_garment_on_white_png(
    path: Path, garment_color: tuple[int, int, int], size: tuple[int, int] = (32, 32)
) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    img = Image.new("RGB", size, (255, 255, 255))
    arr = np.asarray(img, dtype=np.uint8).copy()
    h, w, _ = arr.shape
    arr[h // 4 : (3 * h) // 4, w // 4 : (3 * w) // 4] = garment_color
    Image.fromarray(arr, mode="RGB").save(path, format="PNG")


def make_textured_swatch_png(
    path: Path, base_color: tuple[int, int, int], size: tuple[int, int] = (32, 32)
) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    arr = np.zeros((size[1], size[0], 3), dtype=np.uint8)
    for y in range(size[1]):
        for x in range(size[0]):
            delta = 40 if (x + y) % 2 == 0 else -40
            arr[y, x] = [
                int(np.clip(base_color[0] + delta, 0, 255)),
                int(np.clip(base_color[1] + delta, 0, 255)),
                int(np.clip(base_color[2] + delta, 0, 255)),
            ]
    Image.fromarray(arr, mode="RGB").save(path, format="PNG")


def make_motif_garment_on_white_png(path: Path, size: tuple[int, int] = (128, 128)) -> None:
    """Create a patterned garment centered on a white background (masked=True, rich keypoints)."""
    path.parent.mkdir(parents=True, exist_ok=True)
    arr = np.full((size[1], size[0], 3), 255, dtype=np.uint8)
    y0, y1 = size[1] // 4, (3 * size[1]) // 4
    x0, x1 = size[0] // 4, (3 * size[0]) // 4
    for y in range(y0, y1):
        for x in range(x0, x1):
            arr[y, x] = [
                int((x * 5 + y * 3) % 200 + 30),
                int((x * 2 + y * 7) % 180 + 40),
                int((x * 11 + y * 5) % 190 + 30),
            ]
    Image.fromarray(arr, mode="RGB").save(path, format="PNG")


def encode_image_base64(image: Image.Image) -> str:
    buf = io.BytesIO()
    image.save(buf, format="PNG")
    return base64.b64encode(buf.getvalue()).decode("ascii")
