"""Offline tests for the local FastAPI vision sidecar."""

from __future__ import annotations

import base64
import io
from pathlib import Path

import numpy as np
from fastapi.testclient import TestClient
from PIL import Image

from vision_sidecar.app import create_app
from vision_sidecar.models import PIPELINE_VERSION


class StubModelLoader:
    """Deterministic lightweight stub replacing BiRefNet and DINOv2-Large in tests."""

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
        # Heuristic in stub: if border pixels have high variance (textured edge),
        # treat as full-frame swatch; otherwise return a center-cropped garment mask (50% area).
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
        # Create 8 deterministic patches from mean_rgb + slight spatial offsets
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

        # Solid-color or near-uniform garments yield 0 local keypoints
        if float(np.std(arr)) < 5.0:
            return (
                np.zeros((0, 2), dtype=np.float32),
                np.zeros((0, 8), dtype=np.float32),
                np.zeros((0,), dtype=np.float32),
            )

        # Detect repetitive alternating checkerboard/stripes vs rich motif
        # Checkerboard has almost identical 2x2 patch means everywhere, whereas
        # an illustrated motif has distinct local quadrants/colors.
        kps: list[list[float]] = []
        descs: list[np.ndarray] = []
        scores: list[float] = []

        # Sample an 8x8 grid across the image (64 keypoints)
        xs = np.linspace(0.1 * w, 0.9 * w, 8)
        ys = np.linspace(0.1 * h, 0.9 * h, 8)
        # Monochrome/two-tone repeating texture has constant channel offset (R - G)
        is_repetitive = float(np.std(arr[..., 0] - arr[..., 1])) < 2.0

        # Optionally inject corner background keypoints to test strict mask >= 0.5 filtering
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
                    # Nearly identical descriptors across all keypoints -> low distinctiveness
                    vec = np.array(
                        [1.0, 0.2, 0.1, 0.05, 0.0, 0.0, 0.0, 0.0],
                        dtype=np.float32,
                    )
                else:
                    # Distinct spatially-varying motif descriptor with low self-similarity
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


def encode_image_base64(image: Image.Image) -> str:
    buf = io.BytesIO()
    image.save(buf, format="PNG")
    return base64.b64encode(buf.getvalue()).decode("ascii")


def test_health_endpoint_reports_device_and_empty_index(tmp_path: Path) -> None:
    loader = StubModelLoader(cuda_available=True, gpu_name="NVIDIA GeForce RTX 5070 Ti")
    app = create_app(model_loader=loader, data_dir=tmp_path)
    client = TestClient(app)

    resp = client.get("/health")
    assert resp.status_code == 200
    body = resp.json()
    assert body == {
        "status": "ready",
        "device": "cuda",
        "gpuName": "NVIDIA GeForce RTX 5070 Ti",
        "cudaAvailable": True,
        "modelsLoaded": True,
        "indexImageCount": 0,
        "indexTargetCount": 0,
        "pipelineVersion": PIPELINE_VERSION,
        "errorMessage": None,
    }


def test_index_incremental_persistence_rebuild_and_deletion(tmp_path: Path) -> None:
    data_dir = tmp_path / "data"
    ref_dir = tmp_path / "reference_images"
    make_garment_on_white_png(ref_dir / "polar-bears" / "front.png", (40, 120, 220))
    make_textured_swatch_png(ref_dir / "polar-bears" / "detail.png", (40, 120, 220))
    make_garment_on_white_png(ref_dir / "red-stripes.png", (200, 40, 40))

    loader = StubModelLoader()
    app = create_app(model_loader=loader, data_dir=data_dir)
    client = TestClient(app)

    # Initial index
    res1 = client.post("/index", json={"referenceDir": str(ref_dir)})
    assert res1.status_code == 200
    body1 = res1.json()
    assert body1["totalImages"] == 3
    assert body1["indexedCount"] == 3
    assert body1["skippedCount"] == 0
    assert body1["removedCount"] == 0
    assert len(body1["targets"]) == 2
    assert loader.embed_calls == 3

    # /health reflects indexed counts
    health = client.get("/health").json()
    assert health["indexImageCount"] == 3
    assert health["indexTargetCount"] == 2

    # Second /index skips all unchanged images
    res2 = client.post("/index", json={"referenceDir": str(ref_dir)})
    assert res2.status_code == 200
    body2 = res2.json()
    assert body2["indexedCount"] == 0
    assert body2["skippedCount"] == 3
    assert body2["removedCount"] == 0
    assert loader.embed_calls == 3

    # Modify one image and delete another
    make_garment_on_white_png(ref_dir / "polar-bears" / "front.png", (50, 130, 230))
    (ref_dir / "red-stripes.png").unlink()

    res3 = client.post("/index", json={"referenceDir": str(ref_dir)})
    assert res3.status_code == 200
    body3 = res3.json()
    assert body3["totalImages"] == 2
    assert body3["indexedCount"] == 1
    assert body3["skippedCount"] == 1
    assert body3["removedCount"] == 1
    assert loader.embed_calls == 4

    # forceRebuild re-encodes all remaining images
    res4 = client.post("/index", json={"referenceDir": str(ref_dir), "forceRebuild": True})
    assert res4.status_code == 200
    body4 = res4.json()
    assert body4["indexedCount"] == 2
    assert body4["skippedCount"] == 0
    assert loader.embed_calls == 6

    # New app instance loads persisted index from disk without re-encoding
    loader2 = StubModelLoader()
    app2 = create_app(model_loader=loader2, data_dir=data_dir)
    client2 = TestClient(app2)
    assert client2.get("/health").json()["indexImageCount"] == 2
    res5 = client2.post("/index", json={"referenceDir": str(ref_dir)})
    assert res5.json()["skippedCount"] == 2
    assert loader2.embed_calls == 0


def test_auto_swatch_detection_and_swatch_filename_override(tmp_path: Path) -> None:
    data_dir = tmp_path / "data"
    ref_dir = tmp_path / "reference_images"

    # Garment on white background -> masked=True, isSwatch=False
    make_garment_on_white_png(ref_dir / "target-a" / "garment.png", (30, 140, 220))
    # Textured full-frame -> auto-detected swatch -> masked=False, isSwatch=True
    make_textured_swatch_png(ref_dir / "target-a" / "closeup.png", (30, 140, 220))
    # Garment-like image with *swatch* in filename -> forced bypass without calling mask model
    make_garment_on_white_png(ref_dir / "target-a" / "My_SWATCH_crop.png", (30, 140, 220))

    loader = StubModelLoader()
    app = create_app(model_loader=loader, data_dir=data_dir)
    client = TestClient(app)

    res = client.post("/index", json={"referenceDir": str(ref_dir)})
    assert res.status_code == 200
    images = {img["relativePath"]: img for img in res.json()["targets"][0]["images"]}

    assert images["target-a/garment.png"]["masked"] is True
    assert images["target-a/garment.png"]["isSwatch"] is False
    assert images["target-a/closeup.png"]["masked"] is False
    assert images["target-a/closeup.png"]["isSwatch"] is True
    assert images["target-a/My_SWATCH_crop.png"]["masked"] is False
    assert images["target-a/My_SWATCH_crop.png"]["isSwatch"] is True
    # Only the 2 non-*swatch*-named images should invoke predict_foreground_mask
    assert loader.mask_calls == 2


def test_score_max_aggregation_color_weighting_and_precomputed_embeddings(tmp_path: Path) -> None:
    data_dir = tmp_path / "data"
    ref_dir = tmp_path / "reference_images"

    # Two distinct Reference Targets: blue-bear and red-stripe
    make_garment_on_white_png(ref_dir / "blue-bear" / "ref1.png", (30, 120, 220))
    make_garment_on_white_png(ref_dir / "red-stripe" / "ref2.png", (210, 35, 35))

    loader = StubModelLoader()
    app = create_app(model_loader=loader, data_dir=data_dir)
    client = TestClient(app)
    assert client.post("/index", json={"referenceDir": str(ref_dir)}).status_code == 200

    # Listing 1 has two photos: photo 0 is green (poor match),
    # photo 1 is blue (exact match to blue-bear)
    img_green = Image.new("RGB", (32, 32), (255, 255, 255))
    arr_g = np.asarray(img_green, dtype=np.uint8).copy()
    arr_g[8:24, 8:24] = (30, 200, 50)
    img_green = Image.fromarray(arr_g, mode="RGB")

    img_blue = Image.new("RGB", (32, 32), (255, 255, 255))
    arr_b = np.asarray(img_blue, dtype=np.uint8).copy()
    arr_b[8:24, 8:24] = (30, 120, 220)
    img_blue = Image.fromarray(arr_b, mode="RGB")

    score_res = client.post(
        "/score",
        json={
            "referenceDir": str(ref_dir),
            "returnEmbeddings": True,
            "listings": [
                {
                    "listingKey": "ebay:123",
                    "photos": [
                        {
                            "photoIndex": 0,
                            "photoUrl": "https://img.example.com/green.png",
                            "imageBase64": encode_image_base64(img_green),
                        },
                        {
                            "photoIndex": 1,
                            "photoUrl": "https://img.example.com/blue.png",
                            "imageBase64": encode_image_base64(img_blue),
                        },
                    ],
                }
            ],
        },
    )
    assert score_res.status_code == 200
    body = score_res.json()
    match = body["results"]["ebay:123"]
    assert match is not None
    assert match["targetId"] == "blue-bear"
    assert match["targetName"] == "blue-bear"
    assert match["referenceImageRelativePath"] == "blue-bear/ref1.png"
    assert match["matchedPhotoUrl"] == "https://img.example.com/blue.png"
    assert match["matchedPhotoIndex"] == 1
    assert abs(match["patchScore"] - 1.0) < 1e-4
    assert abs(match["colorScore"] - 1.0) < 1e-4
    assert abs(match["score"] - (0.85 * match["patchScore"] + 0.15 * match["colorScore"])) < 1e-5

    # Verify returned embeddings can be reused without imageBase64 and filtered by activeTargetIds
    blue_emb = body["embeddings"]["https://img.example.com/blue.png"]
    embed_calls_before = loader.embed_calls
    rescore_res = client.post(
        "/score",
        json={
            "referenceDir": str(ref_dir),
            "activeTargetIds": ["red-stripe"],
            "listings": [
                {
                    "listingKey": "ebay:123",
                    "photos": [
                        {
                            "photoIndex": 1,
                            "photoUrl": "https://img.example.com/blue.png",
                            "embedding": blue_emb,
                        }
                    ],
                }
            ],
        },
    )
    assert rescore_res.status_code == 200
    assert loader.embed_calls == embed_calls_before
    red_match = rescore_res.json()["results"]["ebay:123"]
    assert red_match is not None
    assert red_match["targetId"] == "red-stripe"
    assert red_match["score"] < match["score"]


def test_shutdown_endpoint_returns_ok(tmp_path: Path) -> None:
    app = create_app(model_loader=StubModelLoader(), data_dir=tmp_path)
    client = TestClient(app)
    res = client.post("/shutdown")
    assert res.status_code == 200
    assert res.json() == {"ok": True}


def test_index_invalidates_on_pipeline_version_change(tmp_path: Path) -> None:
    import json

    data_dir = tmp_path / "data"
    ref_dir = tmp_path / "reference_images"
    make_garment_on_white_png(ref_dir / "target" / "a.png", (50, 100, 150))

    loader1 = StubModelLoader()
    client1 = TestClient(create_app(model_loader=loader1, data_dir=data_dir))
    assert client1.post("/index", json={"referenceDir": str(ref_dir)}).json()["indexedCount"] == 1

    # Tamper pipelineVersion in persisted index file
    index_file = data_dir / "vision" / "reference-index.json"
    raw = json.loads(index_file.read_text(encoding="utf-8"))
    raw["images"][0]["pipelineVersion"] = "legacy-v0"
    index_file.write_text(json.dumps(raw), encoding="utf-8")

    loader2 = StubModelLoader()
    client2 = TestClient(create_app(model_loader=loader2, data_dir=data_dir))
    res2 = client2.post("/index", json={"referenceDir": str(ref_dir)}).json()
    assert res2["indexedCount"] == 1
    assert res2["skippedCount"] == 0
    assert loader2.embed_calls == 1


def test_cli_rejects_non_loopback_host() -> None:
    import pytest

    from vision_sidecar.app import main

    with pytest.raises(SystemExit):
        main(["--host", "0.0.0.0"])


def test_index_ignores_nested_subdirectories_beyond_one_level(tmp_path: Path) -> None:
    data_dir = tmp_path / "data"
    ref_dir = tmp_path / "reference_images"
    make_garment_on_white_png(ref_dir / "Target" / "top.png", (30, 120, 220))
    make_garment_on_white_png(ref_dir / "Target" / "sub" / "img.png", (200, 40, 40))

    client = TestClient(create_app(model_loader=StubModelLoader(), data_dir=data_dir))
    res = client.post("/index", json={"referenceDir": str(ref_dir)})
    assert res.status_code == 200
    body = res.json()
    assert body["totalImages"] == 1
    assert len(body["targets"]) == 1
    assert [img["relativePath"] for img in body["targets"][0]["images"]] == ["Target/top.png"]


def test_score_reconciles_when_reference_dir_changes(tmp_path: Path) -> None:
    data_dir = tmp_path / "data"
    ref_dir_a = tmp_path / "ref_a"
    ref_dir_b = tmp_path / "ref_b"
    make_garment_on_white_png(ref_dir_a / "target-a" / "a.png", (30, 120, 220))
    make_garment_on_white_png(ref_dir_b / "target-b" / "b.png", (210, 35, 35))

    client = TestClient(create_app(model_loader=StubModelLoader(), data_dir=data_dir))
    assert client.post("/index", json={"referenceDir": str(ref_dir_a)}).status_code == 200

    img_red = Image.new("RGB", (32, 32), (255, 255, 255))
    arr_r = np.asarray(img_red, dtype=np.uint8).copy()
    arr_r[8:24, 8:24] = (210, 35, 35)
    img_red = Image.fromarray(arr_r, mode="RGB")

    # Score against ref_dir_b without calling /index first: should reconcile and match target-b
    res = client.post(
        "/score",
        json={
            "referenceDir": str(ref_dir_b),
            "activeTargetIds": ["target-b"],
            "listings": [
                {
                    "listingKey": "ebay:999",
                    "photos": [
                        {
                            "photoIndex": 0,
                            "photoUrl": "https://img.example.com/red.png",
                            "imageBase64": encode_image_base64(img_red),
                        }
                    ],
                }
            ],
        },
    )
    assert res.status_code == 200
    match = res.json()["results"]["ebay:999"]
    assert match is not None
    assert match["targetId"] == "target-b"
    assert match["referenceImageRelativePath"] == "target-b/b.png"


def test_real_model_loader_casts_inputs_to_model_parameter_dtype(monkeypatch) -> None:
    import contextlib
    import sys
    import types

    from vision_sidecar.models import RealModelLoader

    class FakeTensor:
        def __init__(self, arr: np.ndarray, dtype: str = "float32") -> None:
            self.arr = arr
            self.dtype = dtype
            self.device = "cpu"

        def unsqueeze(self, _dim: int) -> FakeTensor:
            return FakeTensor(self.arr[None, ...], self.dtype)

        def to(self, *args, **kwargs) -> FakeTensor:
            dtype = kwargs.get("dtype", self.dtype)
            return FakeTensor(self.arr, dtype=dtype if dtype is not None else self.dtype)

        def half(self) -> FakeTensor:
            return FakeTensor(self.arr, dtype="float16")

        def float(self) -> FakeTensor:
            return FakeTensor(self.arr.astype(np.float32), dtype="float32")

        def sigmoid(self) -> FakeTensor:
            return self

        def cpu(self) -> FakeTensor:
            return self

        def squeeze(self) -> FakeTensor:
            return FakeTensor(np.squeeze(self.arr), dtype=self.dtype)

        def numpy(self) -> np.ndarray:
            if self.dtype != "float32":
                raise RuntimeError("Half numpy conversion should happen after .float()")
            return self.arr

        def __getitem__(self, item):
            return FakeTensor(self.arr[item], dtype=self.dtype)

    fake_torch = types.ModuleType("torch")
    fake_torch.no_grad = contextlib.nullcontext  # type: ignore[attr-defined]
    fake_torch.float16 = "float16"  # type: ignore[attr-defined]
    fake_torch.float32 = "float32"  # type: ignore[attr-defined]

    fake_transforms = types.ModuleType("torchvision.transforms")
    fake_transforms.Compose = lambda _fns: (  # type: ignore[attr-defined]
        lambda _img: FakeTensor(np.ones((3, 16, 16), dtype=np.float32), "float32")
    )
    fake_transforms.Resize = lambda size: None  # type: ignore[attr-defined]
    fake_transforms.ToTensor = lambda: None  # type: ignore[attr-defined]
    fake_transforms.Normalize = lambda m, s: None  # type: ignore[attr-defined]
    fake_torchvision = types.ModuleType("torchvision")
    fake_torchvision.transforms = fake_transforms  # type: ignore[attr-defined]

    monkeypatch.setitem(sys.modules, "torch", fake_torch)
    monkeypatch.setitem(sys.modules, "torchvision", fake_torchvision)
    monkeypatch.setitem(sys.modules, "torchvision.transforms", fake_transforms)

    class HalfParam:
        dtype = "float16"

    class FakeBiRefNet:
        def parameters(self):
            return iter([HalfParam()])

        def __call__(self, tensor: FakeTensor):
            if tensor.dtype != "float16":
                raise RuntimeError(
                    "Input type (float) and bias type (struct c10::Half) should be the same"
                )
            return [FakeTensor(np.ones((1, 1, 16, 16), dtype=np.float32), dtype="float16")]

    class FakeDinov2:
        config = types.SimpleNamespace(num_register_tokens=4)

        def parameters(self):
            return iter([HalfParam()])

        def __call__(self, pixel_values: FakeTensor):
            if pixel_values.dtype != "float16":
                raise RuntimeError(
                    "Input type (float) and bias type (struct c10::Half) should be the same"
                )
            return types.SimpleNamespace(
                last_hidden_state=FakeTensor(np.ones((1, 9, 8), dtype=np.float32), dtype="float16")
            )

    loader = RealModelLoader()
    loader._models_loaded = True
    loader._device = "cpu"  # Even if device != "cuda", model param dtype drives input cast
    loader._birefnet = FakeBiRefNet()
    loader._dinov2 = FakeDinov2()
    loader._dinov2_processor = lambda images, return_tensors: {
        "pixel_values": FakeTensor(np.ones((1, 3, 16, 16), dtype=np.float32), "float32")
    }

    img = Image.new("RGB", (16, 16), (120, 140, 200))
    mask = loader.predict_foreground_mask(img)
    assert mask.shape == (16, 16)
    emb = loader.extract_patch_embeddings(img, mask)
    assert emb.shape == (4, 8)


def test_unhandled_exception_returns_json_detail_on_500(tmp_path: Path) -> None:
    data_dir = tmp_path / "data"
    ref_dir = tmp_path / "refs"
    make_garment_on_white_png(ref_dir / "Target" / "img.png", (30, 120, 220))

    class FailingModelLoader(StubModelLoader):
        def predict_foreground_mask(self, image: Image.Image) -> np.ndarray:
            raise RuntimeError("simulated CUDA dtype mismatch")

    client = TestClient(
        create_app(model_loader=FailingModelLoader(), data_dir=data_dir),
        raise_server_exceptions=False,
    )
    res = client.post("/index", json={"referenceDir": str(ref_dir)})
    assert res.status_code == 500
    assert res.json() == {"detail": "RuntimeError: simulated CUDA dtype mismatch"}


def test_index_persists_tensors_in_binary_npz_and_keeps_json_manifest_compact(
    tmp_path: Path,
) -> None:
    import json

    data_dir = tmp_path / "data"
    ref_dir = tmp_path / "reference_images"
    make_garment_on_white_png(ref_dir / "dino2" / "cherokee dinosaurs 2-1.png", (30, 120, 220))
    make_garment_on_white_png(ref_dir / "red-stripes.png", (210, 35, 35))

    loader1 = StubModelLoader()
    client1 = TestClient(create_app(model_loader=loader1, data_dir=data_dir))
    res1 = client1.post("/index", json={"referenceDir": str(ref_dir)})
    assert res1.status_code == 200
    assert res1.json()["indexedCount"] == 2

    vision_dir = data_dir / "vision"
    manifest_file = vision_dir / "reference-index.json"
    archive_file = vision_dir / "reference-index.npz"
    assert manifest_file.exists()
    assert archive_file.exists()
    assert [p.name for p in vision_dir.glob("*.tmp*")] == []

    manifest = json.loads(manifest_file.read_text(encoding="utf-8"))
    assert len(manifest["images"]) == 2
    for rec in manifest["images"]:
        assert "patchFeatures" not in rec
        assert "labHist" not in rec

    with np.load(archive_file) as archive:
        tensor_keys = [k for k in archive.files if not k.startswith("__")]
        assert len(tensor_keys) == 8
        for key in tensor_keys:
            if key.endswith("__lkp") or key.endswith("__ldesc"):
                assert archive[key].dtype == np.float16
            else:
                assert archive[key].dtype == np.float32

    # Score before reload
    listing_img = Image.new("RGB", (32, 32), (255, 255, 255))
    arr_listing = np.asarray(listing_img, dtype=np.uint8).copy()
    arr_listing[8:24, 8:24] = (30, 120, 220)
    listing_b64 = encode_image_base64(Image.fromarray(arr_listing, mode="RGB"))
    score_payload = {
        "referenceDir": str(ref_dir),
        "listings": [
            {
                "listingKey": "ebay:42",
                "photos": [
                    {
                        "photoIndex": 0,
                        "photoUrl": "https://img.example.com/blue-dino.png",
                        "imageBase64": listing_b64,
                    }
                ],
            }
        ],
    }
    match_before = client1.post("/score", json=score_payload).json()["results"]["ebay:42"]

    # Reload in a brand-new app instance without re-encoding
    loader2 = StubModelLoader()
    client2 = TestClient(create_app(model_loader=loader2, data_dir=data_dir))
    assert client2.get("/health").json()["indexImageCount"] == 2
    res2 = client2.post("/index", json={"referenceDir": str(ref_dir)})
    assert res2.json()["skippedCount"] == 2
    assert loader2.embed_calls == 0

    match_after = client2.post("/score", json=score_payload).json()["results"]["ebay:42"]
    assert match_after == match_before
    assert match_after["targetId"] == "dino2"
    assert match_after["referenceImageRelativePath"] == "dino2/cherokee dinosaurs 2-1.png"


def test_index_rebuilds_cleanly_on_missing_corrupted_or_mismatched_npz_archive(
    tmp_path: Path,
) -> None:
    import json

    data_dir = tmp_path / "data"
    ref_dir = tmp_path / "reference_images"
    make_garment_on_white_png(ref_dir / "target-a" / "a.png", (30, 120, 220))
    make_garment_on_white_png(ref_dir / "target-b" / "b.png", (210, 35, 35))

    client1 = TestClient(create_app(model_loader=StubModelLoader(), data_dir=data_dir))
    assert client1.post("/index", json={"referenceDir": str(ref_dir)}).json()["indexedCount"] == 2

    manifest_file = data_dir / "vision" / "reference-index.json"
    archive_file = data_dir / "vision" / "reference-index.npz"

    def assert_rebuilds_cleanly(expected_count: int) -> TestClient:
        loader = StubModelLoader()
        client = TestClient(create_app(model_loader=loader, data_dir=data_dir))
        health = client.get("/health").json()
        assert health["indexImageCount"] == 0
        assert health["pipelineVersion"] == PIPELINE_VERSION
        rebuilt = client.post("/index", json={"referenceDir": str(ref_dir)}).json()
        assert rebuilt["indexedCount"] == expected_count
        assert rebuilt["skippedCount"] == 0
        assert loader.embed_calls == expected_count
        assert archive_file.exists()
        return client

    # 1. Missing .npz archive -> loads empty without crashing and rebuilds cleanly
    archive_file.unlink()
    assert_rebuilds_cleanly(2)

    # 2. Corrupted .npz archive -> loads empty without crashing and rebuilds cleanly
    archive_file.write_bytes(b"not a valid npz zip archive")
    assert_rebuilds_cleanly(2)

    # 3. Mismatched archive/manifest pair (simulated torn write where .npz comes from another save)
    saved_manifest_text = manifest_file.read_text(encoding="utf-8")
    make_garment_on_white_png(ref_dir / "target-c" / "c.png", (40, 190, 80))
    client_newer = TestClient(create_app(model_loader=StubModelLoader(), data_dir=data_dir))
    res_newer = client_newer.post("/index", json={"referenceDir": str(ref_dir)}).json()
    assert res_newer["totalImages"] == 3
    # Restore older manifest alongside newer .npz archive -> must detect mismatch and rebuild all
    manifest_file.write_text(saved_manifest_text, encoding="utf-8")
    client_rebuilt = assert_rebuilds_cleanly(3)

    # 4. Subsequent /index skips all unchanged images once rebuilt
    res_repeat = client_rebuilt.post("/index", json={"referenceDir": str(ref_dir)}).json()
    assert res_repeat["indexedCount"] == 0
    assert res_repeat["skippedCount"] == 3

    # 5. Legacy v1 plain-JSON index without .npz -> rebuilds into v2 .npz + JSON manifest
    archive_file.unlink()
    manifest_file.write_text(
        json.dumps(
            {
                "pipelineVersion": "birefnet-dinov2-vitl14-reg-lab-v1",
                "referenceDir": str(ref_dir.resolve()),
                "images": [
                    {
                        "id": "target-a/a.png",
                        "targetId": "target-a",
                        "targetName": "target-a",
                        "relativePath": "target-a/a.png",
                        "sha256": "legacy",
                        "pipelineVersion": "birefnet-dinov2-vitl14-reg-lab-v1",
                        "isSwatch": False,
                        "masked": True,
                        "patchFeatures": [[0.1, 0.2]],
                        "labHist": [1.0],
                    }
                ],
            }
        ),
        encoding="utf-8",
    )
    assert_rebuilds_cleanly(3)


def test_real_model_loader_lazily_loads_aliked_and_lightglue(monkeypatch) -> None:
    import contextlib
    import sys
    import types

    from vision_sidecar.models import (
        ALIKED_MAX_KEYPOINTS,
        ALIKED_MODEL_NAME,
        RealModelLoader,
    )

    recorded: dict[str, object] = {}

    class FakeTensor:
        def __init__(self, arr: np.ndarray, device: str = "cpu") -> None:
            self.arr = np.asarray(arr, dtype=np.float32)
            self.device = device

        def to(self, *args, **kwargs) -> FakeTensor:
            dev = kwargs.get("device", args[0] if args else self.device)
            return FakeTensor(self.arr, str(dev))

        def unsqueeze(self, _dim: int) -> FakeTensor:
            return FakeTensor(self.arr[None, ...], self.device)

        def detach(self) -> FakeTensor:
            return self

        def float(self) -> FakeTensor:
            return self

        def cpu(self) -> FakeTensor:
            return FakeTensor(self.arr, "cpu")

        def numpy(self) -> np.ndarray:
            return self.arr

    fake_torch = types.ModuleType("torch")
    fake_torch.no_grad = contextlib.nullcontext  # type: ignore[attr-defined]
    fake_torch.float32 = "float32"  # type: ignore[attr-defined]
    fake_torch.long = "int64"  # type: ignore[attr-defined]
    fake_torch.device = lambda d: str(d)  # type: ignore[attr-defined]
    fake_torch.from_numpy = lambda arr: FakeTensor(arr)  # type: ignore[attr-defined]
    fake_torch.tensor = lambda data, dtype=None, device=None: FakeTensor(
        np.asarray(data, dtype=np.float32), str(device or "cpu")
    )  # type: ignore[attr-defined]
    fake_torch.cuda = types.SimpleNamespace(  # type: ignore[attr-defined]
        is_available=lambda: True,
        get_device_name=lambda _idx: "NVIDIA GeForce RTX 5070 Ti",
    )

    class FakeALIKED:
        @classmethod
        def from_pretrained(
            cls,
            model_name: str = "aliked-n16",
            max_num_keypoints: int = -1,
            device=None,
        ) -> FakeALIKED:
            recorded["aliked_args"] = (model_name, max_num_keypoints, str(device))
            return cls()

        def __call__(self, tensor: FakeTensor):
            recorded["aliked_input_shape"] = tensor.arr.shape
            recorded["aliked_input_device"] = tensor.device
            return [
                types.SimpleNamespace(
                    keypoints=FakeTensor(np.array([[10.0, 20.0], [30.0, 40.0]], dtype=np.float32)),
                    descriptors=FakeTensor(np.ones((2, 128), dtype=np.float32)),
                    keypoint_scores=FakeTensor(np.array([0.8, 0.9], dtype=np.float32)),
                )
            ]

    class FakeLightGlue:
        def __init__(self, features: str = "superpoint") -> None:
            recorded["lightglue_features"] = features
            self.eval_called = False

        def to(self, device) -> FakeLightGlue:
            recorded["lightglue_device"] = str(device)
            return self

        def eval(self) -> FakeLightGlue:
            self.eval_called = True
            recorded["lightglue_eval"] = True
            return self

        def __call__(self, data: dict):
            recorded["lightglue_keys"] = sorted(data.keys())
            recorded["image0_size"] = data["image0"]["image_size"].arr.tolist()
            return {
                "matches": [FakeTensor(np.array([[0, 1], [1, 0]], dtype=np.int32))],
                "scores": [FakeTensor(np.array([0.92, 0.65], dtype=np.float32))],
            }

    fake_kf = types.ModuleType("kornia.feature")
    fake_kf.ALIKED = FakeALIKED  # type: ignore[attr-defined]
    fake_kf.LightGlue = FakeLightGlue  # type: ignore[attr-defined]
    fake_kornia = types.ModuleType("kornia")
    fake_kornia.feature = fake_kf  # type: ignore[attr-defined]

    monkeypatch.setitem(sys.modules, "torch", fake_torch)
    monkeypatch.setitem(sys.modules, "kornia", fake_kornia)
    monkeypatch.setitem(sys.modules, "kornia.feature", fake_kf)

    loader = RealModelLoader()
    # Stage 2 models must not be loaded until extract/match is called
    assert loader._stage2_loaded is False

    img = Image.new("RGB", (64, 48), (120, 140, 200))
    kps, descs, kp_scores = loader.extract_local_features(img)
    assert loader._stage2_loaded is True
    assert recorded["aliked_args"] == (ALIKED_MODEL_NAME, ALIKED_MAX_KEYPOINTS, "cuda")
    assert recorded["lightglue_features"] == "aliked"
    assert recorded["lightglue_device"] == "cuda"
    assert recorded["lightglue_eval"] is True
    assert recorded["aliked_input_shape"] == (1, 3, 48, 64)
    assert recorded["aliked_input_device"] == "cuda"
    assert kps.shape == (2, 2) and kps.dtype == np.float32
    assert descs.shape == (2, 128) and descs.dtype == np.float32
    assert kp_scores.shape == (2,) and kp_scores.dtype == np.float32

    matches, match_scores = loader.match_local_features(kps, descs, (64, 48), kps, descs, (64, 48))
    assert recorded["image0_size"] == [[64.0, 48.0]]
    assert matches.shape == (2, 2) and matches.dtype == np.int32
    assert match_scores.shape == (2,) and match_scores.dtype == np.float32

    # Empty keypoints short-circuit without calling LightGlue
    empty_m, empty_s = loader.match_local_features(
        np.zeros((0, 2), dtype=np.float32),
        np.zeros((0, 128), dtype=np.float32),
        (64, 48),
        kps,
        descs,
        (64, 48),
    )
    assert empty_m.shape == (0, 2)
    assert empty_s.shape == (0,)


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


def test_stage2_foreground_crop_mask_filtering_and_swatch_bypass(tmp_path: Path) -> None:
    from vision_sidecar.index_store import ReferenceIndexStore, resolve_index_path

    data_dir = tmp_path / "data"
    ref_dir = tmp_path / "reference_images"
    make_motif_garment_on_white_png(ref_dir / "motif" / "garment.png", size=(200, 160))
    make_textured_swatch_png(
        ref_dir / "motif" / "fabric_swatch.png", (60, 120, 200), size=(200, 160)
    )

    class DiamondMaskStubLoader(StubModelLoader):
        def predict_foreground_mask(self, image: Image.Image) -> np.ndarray:
            self.mask_calls += 1
            h, w = image.size[1], image.size[0]
            yy, xx = np.ogrid[:h, :w]
            # Diamond centered in image: corners of its tight bbox are background (mask == 0)
            dist = np.abs(xx - w / 2.0) / (w / 4.0) + np.abs(yy - h / 2.0) / (h / 4.0)
            return (dist <= 1.0).astype(np.float32)

    loader = DiamondMaskStubLoader()
    loader.include_background_keypoints = True
    client = TestClient(create_app(model_loader=loader, data_dir=data_dir))
    res = client.post("/index", json={"referenceDir": str(ref_dir)})
    assert res.status_code == 200

    # Both cropped/resized Stage 2 inputs must have longest side in [512, 640]
    assert len(loader.last_local_crop_sizes) == 2
    for w, h in loader.last_local_crop_sizes:
        assert 512 <= max(w, h) <= 640

    store = ReferenceIndexStore(resolve_index_path(data_dir=data_dir))
    garment_entry = store.entries["motif/garment.png"]
    swatch_entry = store.entries["motif/fabric_swatch.png"]

    # Swatch bypasses masking/cropping so it retains all 64 grid + 4 corner keypoints = 68.
    # Garment filters keypoints strictly to mask >= 0.5, excluding corner background keypoints.
    assert garment_entry.is_swatch is False
    assert swatch_entry.is_swatch is True
    assert swatch_entry.local_keypoints.shape[0] == 68
    assert garment_entry.local_keypoints.shape[0] < 64


def test_stage2_reliability_weight_and_texture_override(tmp_path: Path) -> None:
    data_dir = tmp_path / "data"
    ref_dir = tmp_path / "reference_images"
    make_motif_garment_on_white_png(ref_dir / "prints" / "illustrated_dino.png", size=(128, 128))
    make_textured_swatch_png(
        ref_dir / "prints" / "plaid_repeat.png", (180, 40, 40), size=(128, 128)
    )
    make_motif_garment_on_white_png(ref_dir / "prints" / "Red_TEXTURE_plaid.png", size=(128, 128))
    make_garment_on_white_png(
        ref_dir / "prints" / "solid_blank.png", (40, 100, 200), size=(128, 128)
    )

    client = TestClient(create_app(model_loader=StubModelLoader(), data_dir=data_dir))
    res = client.post("/index", json={"referenceDir": str(ref_dir)})
    assert res.status_code == 200
    images = {img["relativePath"]: img for img in res.json()["targets"][0]["images"]}

    assert images["prints/illustrated_dino.png"]["localReliability"] > 0.4
    assert images["prints/plaid_repeat.png"]["localReliability"] < 0.2
    assert images["prints/Red_TEXTURE_plaid.png"]["localReliability"] == 0.0
    assert images["prints/solid_blank.png"]["localReliability"] == 0.0


def test_stage2_gating_floor_and_texture_bypass(tmp_path: Path) -> None:
    data_dir = tmp_path / "data"
    ref_dir = tmp_path / "reference_images"
    make_motif_garment_on_white_png(ref_dir / "dino" / "dino.png", size=(96, 96))
    make_motif_garment_on_white_png(ref_dir / "plaid" / "Red_texture_plaid.png", size=(96, 96))

    loader = StubModelLoader()
    client = TestClient(create_app(model_loader=loader, data_dir=data_dir))
    assert client.post("/index", json={"referenceDir": str(ref_dir)}).status_code == 200
    extract_after_index = loader.local_extract_calls

    # Unrelated dark garment -> Stage 1 < 0.60 -> Stage 2 bypassed
    img_low = Image.new("RGB", (64, 64), (255, 255, 255))
    arr_g = np.asarray(img_low, dtype=np.uint8).copy()
    arr_g[16:48, 16:48] = (0, 0, 10)
    img_low = Image.fromarray(arr_g, mode="RGB")

    res = client.post(
        "/score",
        json={
            "referenceDir": str(ref_dir),
            "activeTargetIds": ["dino"],
            "returnEmbeddings": True,
            "listings": [
                {
                    "listingKey": "ebay:low",
                    "photos": [
                        {
                            "photoIndex": 0,
                            "photoUrl": "https://img.example.com/low.png",
                            "imageBase64": encode_image_base64(img_low),
                        }
                    ],
                }
            ],
        },
    )
    assert res.status_code == 200
    body = res.json()
    match = body["results"]["ebay:low"]
    assert match is not None
    assert match["score"] < 0.60
    assert match["localScore"] is None
    assert match["localMatcher"] == "ALIKED+LightGlue"
    assert match["localMatchCount"] is None
    assert loader.local_extract_calls == extract_after_index
    assert loader.local_match_calls == 0
    assert body["embeddings"]["https://img.example.com/low.png"]["stage2PayloadBase64"] is None

    # Texture-only reference (r == 0) bypasses Stage 2 even when Stage 1 >= 0.60
    with Image.open(ref_dir / "plaid" / "Red_texture_plaid.png") as tex_img:
        tex_b64 = encode_image_base64(tex_img.copy())
    res_tex = client.post(
        "/score",
        json={
            "referenceDir": str(ref_dir),
            "activeTargetIds": ["plaid"],
            "listings": [
                {
                    "listingKey": "ebay:tex",
                    "photos": [
                        {
                            "photoIndex": 0,
                            "photoUrl": "https://img.example.com/tex.png",
                            "imageBase64": tex_b64,
                        }
                    ],
                }
            ],
        },
    )
    assert res_tex.status_code == 200
    tex_match = res_tex.json()["results"]["ebay:tex"]
    assert tex_match is not None
    assert tex_match["score"] >= 0.60
    assert tex_match["localScore"] is None
    assert tex_match["localMatcher"] == "ALIKED+LightGlue"
    assert tex_match["localMatchCount"] is None
    assert loader.local_match_calls == 0


def test_stage2_candidate_budget_top5_spanning_top3_targets(tmp_path: Path) -> None:
    data_dir = tmp_path / "data"
    ref_dir = tmp_path / "reference_images"
    # Target A has 4 identical high-scoring refs; Targets B, C, D each have 1 ref
    for i in range(4):
        make_motif_garment_on_white_png(ref_dir / "target-a" / f"a{i}.png", size=(96, 96))
    make_motif_garment_on_white_png(ref_dir / "target-b" / "b0.png", size=(96, 96))
    make_motif_garment_on_white_png(ref_dir / "target-c" / "c0.png", size=(96, 96))
    make_motif_garment_on_white_png(ref_dir / "target-d" / "d0.png", size=(96, 96))

    loader = StubModelLoader()
    client = TestClient(create_app(model_loader=loader, data_dir=data_dir))
    assert client.post("/index", json={"referenceDir": str(ref_dir)}).status_code == 200

    with Image.open(ref_dir / "target-a" / "a0.png") as q_img:
        q_b64 = encode_image_base64(q_img.copy())

    res = client.post(
        "/score",
        json={
            "referenceDir": str(ref_dir),
            "listings": [
                {
                    "listingKey": "ebay:budget",
                    "photos": [
                        {
                            "photoIndex": 0,
                            "photoUrl": "https://img.example.com/q.png",
                            "imageBase64": q_b64,
                        }
                    ],
                }
            ],
        },
    )
    assert res.status_code == 200
    # Capped at 5 candidates total (even though 7 refs cleared 0.60)
    assert loader.local_match_calls == 5

    # Also verify directly via select_stage2_candidates that 3 distinct targets are covered
    from vision_sidecar.pipeline import select_stage2_candidates

    ranked = [
        ("target-a", "a0"),
        ("target-a", "a1"),
        ("target-a", "a2"),
        ("target-a", "a3"),
        ("target-b", "b0"),
        ("target-c", "c0"),
        ("target-d", "d0"),
    ]
    selected = select_stage2_candidates(ranked, lambda item: item[0])
    assert len(selected) == 5
    assert len({item[0] for item in selected}) >= 3


def test_stage2_nonrigid_promotes_true_match_and_demotes_false_positive_and_caches(
    tmp_path: Path,
) -> None:
    data_dir = tmp_path / "data"
    ref_dir = tmp_path / "reference_images"
    make_motif_garment_on_white_png(ref_dir / "exact-dino" / "ref.png", size=(96, 96))

    # Custom stub where:
    # - Stage 1 gives ~0.68 to both true-match (folded/rotated) and lookalike false-positive
    # - True-match has locally-consistent non-rigid correspondences (even with 90-deg rotation)
    # - False-positive has only 4 isolated scattered correspondences (fails local consistency)
    class RerankStubLoader(StubModelLoader):
        def extract_patch_embeddings(
            self, image: Image.Image, mask: np.ndarray | None = None
        ) -> np.ndarray:
            self.embed_calls += 1
            arr = np.asarray(image.convert("RGB"), dtype=np.float32)
            h, w, _ = arr.shape
            center_r = float(arr[h // 2, w // 2, 0])
            # Test queries have solid center_r == 100 or 200 -> Stage 1 ~ 0.65
            is_query = center_r in (100.0, 200.0)
            base = np.array([1.0, 0.0, 0.0, 0.0], dtype=np.float32)
            if is_query:
                base = np.array([0.75, 0.66, 0.0, 0.0], dtype=np.float32)
            return np.tile(base / np.linalg.norm(base), (8, 1)).astype(np.float32)

        def extract_local_features(
            self, image: Image.Image
        ) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
            self.local_extract_calls += 1
            w, h = image.size
            self.last_local_crop_sizes.append((w, h))
            arr = np.asarray(image.convert("RGB"), dtype=np.float32)
            n = 64
            xs = np.linspace(0.2 * w, 0.8 * w, n)
            ys = np.linspace(0.2 * h, 0.8 * h, n)
            kps = np.stack([xs, ys], axis=1).astype(np.float32)
            center_r = float(arr[h // 2, w // 2, 0])
            if 90 <= center_r <= 110:
                # False lookalike: scattered coordinates, descriptors match only 4 points
                descs = np.eye(n, dtype=np.float32) * -1.0
                for idx in [0, 21, 42, 63]:
                    descs[idx, idx] = 1.0
            else:
                # Reference or rotated/folded true match
                descs = np.eye(n, dtype=np.float32)
                if 190 <= center_r <= 210:
                    # True match rotated 90 degrees + slight non-rigid jitter (non-planar)
                    kps = np.stack([ys, w - xs], axis=1).astype(np.float32)
            return kps, descs, np.full((n,), 0.9, dtype=np.float32)

    loader = RerankStubLoader()
    client = TestClient(create_app(model_loader=loader, data_dir=data_dir))
    assert client.post("/index", json={"referenceDir": str(ref_dir)}).status_code == 200

    # True folded match (center_r == 200)
    true_img = Image.new("RGB", (64, 64), (255, 255, 255))
    arr_t = np.asarray(true_img, dtype=np.uint8).copy()
    arr_t[16:48, 16:48] = (200, 120, 120)
    true_b64 = encode_image_base64(Image.fromarray(arr_t, mode="RGB"))

    # Lookalike false positive (center_r == 100)
    false_img = Image.new("RGB", (64, 64), (255, 255, 255))
    arr_f = np.asarray(false_img, dtype=np.uint8).copy()
    arr_f[16:48, 16:48] = (100, 120, 120)
    false_b64 = encode_image_base64(Image.fromarray(arr_f, mode="RGB"))

    score_res = client.post(
        "/score",
        json={
            "referenceDir": str(ref_dir),
            "returnEmbeddings": True,
            "listings": [
                {
                    "listingKey": "ebay:true",
                    "photos": [
                        {
                            "photoIndex": 0,
                            "photoUrl": "https://img.example.com/true.png",
                            "imageBase64": true_b64,
                        }
                    ],
                },
                {
                    "listingKey": "ebay:false",
                    "photos": [
                        {
                            "photoIndex": 0,
                            "photoUrl": "https://img.example.com/false.png",
                            "imageBase64": false_b64,
                        }
                    ],
                },
            ],
        },
    )
    assert score_res.status_code == 200
    body = score_res.json()
    true_match = body["results"]["ebay:true"]
    false_match = body["results"]["ebay:false"]

    assert true_match["localMatcher"] == "ALIKED+LightGlue"
    assert true_match["localScore"] > 0.80
    assert true_match["localMatchCount"] >= 20
    assert true_match["score"] > 0.70

    # False positive had only 4 scattered matches -> rejected by local consistency -> localScore=0
    assert false_match["localMatcher"] == "ALIKED+LightGlue"
    assert false_match["localScore"] == 0.0
    assert false_match["localMatchCount"] == 0
    # Blended score drops below 0.60 floor (so skipped listings at ~0.59 rank above it)
    assert false_match["score"] < 0.60

    # Verify compact base64 Stage 2 payload round-trip without re-sending raw images
    true_emb = body["embeddings"]["https://img.example.com/true.png"]
    assert isinstance(true_emb["stage2PayloadBase64"], str)
    assert len(true_emb["stage2PayloadBase64"]) > 0

    extract_calls_before = loader.local_extract_calls
    rescore_res = client.post(
        "/score",
        json={
            "referenceDir": str(ref_dir),
            "listings": [
                {
                    "listingKey": "ebay:true",
                    "photos": [
                        {
                            "photoIndex": 0,
                            "photoUrl": "https://img.example.com/true.png",
                            "embedding": true_emb,
                        }
                    ],
                }
            ],
        },
    )
    assert rescore_res.status_code == 200
    assert loader.local_extract_calls == extract_calls_before
    assert rescore_res.json()["results"]["ebay:true"] == true_match


def test_real_model_loader_lazily_loads_loftr_and_efficientloftr(monkeypatch) -> None:
    import contextlib
    import sys
    import types

    from vision_sidecar.models import (
        EFFICIENTLOFTR_MODEL_ID,
        LOFTR_PRETRAINED,
        RealModelLoader,
    )

    recorded: dict[str, object] = {}

    class FakeTensor:
        def __init__(self, arr: np.ndarray, device: str = "cpu") -> None:
            self.arr = np.asarray(arr, dtype=np.float32)
            self.device = device

        def to(self, *args, **kwargs) -> FakeTensor:
            dev = kwargs.get("device", args[0] if args else self.device)
            return FakeTensor(self.arr, str(dev))

        def unsqueeze(self, _dim: int) -> FakeTensor:
            return FakeTensor(self.arr[None, ...], self.device)

        def detach(self) -> FakeTensor:
            return self

        def float(self) -> FakeTensor:
            return self

        def cpu(self) -> FakeTensor:
            return FakeTensor(self.arr, "cpu")

        def numpy(self) -> np.ndarray:
            return self.arr

    cuda_state = {"available": True, "reset_calls": 0, "peak_bytes": 1500 * 1024 * 1024}

    fake_torch = types.ModuleType("torch")
    fake_torch.no_grad = contextlib.nullcontext  # type: ignore[attr-defined]
    fake_torch.float32 = "float32"  # type: ignore[attr-defined]
    fake_torch.device = lambda d: str(d)  # type: ignore[attr-defined]
    fake_torch.from_numpy = lambda arr: FakeTensor(arr)  # type: ignore[attr-defined]

    def _reset_peak() -> None:
        cuda_state["reset_calls"] += 1

    fake_torch.cuda = types.SimpleNamespace(  # type: ignore[attr-defined]
        is_available=lambda: cuda_state["available"],
        get_device_name=lambda _idx: "NVIDIA GeForce RTX 5070 Ti",
        reset_peak_memory_stats=_reset_peak,
        max_memory_allocated=lambda: cuda_state["peak_bytes"],
    )

    class FakeLoFTR:
        def __init__(self, pretrained: str | None = "outdoor") -> None:
            recorded["loftr_pretrained"] = pretrained

        def to(self, device) -> FakeLoFTR:
            recorded["loftr_device"] = str(device)
            return self

        def eval(self) -> FakeLoFTR:
            recorded["loftr_eval"] = True
            return self

        def __call__(self, data: dict):
            recorded["loftr_image0_shape"] = data["image0"].arr.shape
            recorded["loftr_image1_shape"] = data["image1"].arr.shape
            recorded["loftr_image0_device"] = data["image0"].device
            return {
                "keypoints0": FakeTensor(np.array([[10.0, 20.0], [30.0, 40.0]], dtype=np.float32)),
                "keypoints1": FakeTensor(np.array([[12.0, 22.0], [32.0, 42.0]], dtype=np.float32)),
                "confidence": FakeTensor(np.array([0.85, 0.72], dtype=np.float32)),
            }

    fake_kf = types.ModuleType("kornia.feature")
    fake_kf.LoFTR = FakeLoFTR  # type: ignore[attr-defined]
    fake_kornia = types.ModuleType("kornia")
    fake_kornia.feature = fake_kf  # type: ignore[attr-defined]

    class FakeBatchFeature(dict):
        def to(self, device) -> FakeBatchFeature:
            recorded["eff_inputs_device"] = str(device)
            return self

    class FakeEffProcessor:
        @classmethod
        def from_pretrained(cls, model_id: str, **kwargs) -> FakeEffProcessor:
            recorded["eff_proc_id"] = model_id
            recorded["eff_proc_kwargs"] = kwargs
            return cls()

        def __call__(self, images, return_tensors: str = "pt"):
            recorded["eff_proc_pair_len"] = len(images)
            return FakeBatchFeature({"pixel_values": FakeTensor(np.zeros((1, 2, 3, 48, 64)))})

        def post_process_keypoint_matching(self, outputs, target_sizes, threshold: float = 0.0):
            recorded["eff_target_sizes"] = target_sizes
            recorded["eff_threshold"] = threshold
            return [
                {
                    "keypoints0": FakeTensor(np.array([[5, 6], [15, 16]], dtype=np.int32)),
                    "keypoints1": FakeTensor(np.array([[7, 8], [17, 18]], dtype=np.int32)),
                    "matching_scores": FakeTensor(np.array([0.91, 0.64], dtype=np.float32)),
                }
            ]

    class FakeEffModel:
        @classmethod
        def from_pretrained(cls, model_id: str, **kwargs) -> FakeEffModel:
            recorded["eff_model_id"] = model_id
            return cls()

        def to(self, device) -> FakeEffModel:
            recorded["eff_model_device"] = str(device)
            return self

        def eval(self) -> FakeEffModel:
            recorded["eff_model_eval"] = True
            return self

        def __call__(self, **inputs):
            return {"raw": True}

    fake_transformers = types.ModuleType("transformers")
    fake_transformers.AutoImageProcessor = FakeEffProcessor  # type: ignore[attr-defined]
    fake_transformers.AutoModelForKeypointMatching = FakeEffModel  # type: ignore[attr-defined]

    monkeypatch.setitem(sys.modules, "torch", fake_torch)
    monkeypatch.setitem(sys.modules, "kornia", fake_kornia)
    monkeypatch.setitem(sys.modules, "kornia.feature", fake_kf)
    monkeypatch.setitem(sys.modules, "transformers", fake_transformers)

    loader = RealModelLoader(hf_cache_dir="/tmp/hf-cache")
    assert loader._loftr is None
    assert loader._efficientloftr is None

    q_img = Image.new("RGB", (64, 48), (120, 140, 200))
    r_img = Image.new("RGB", (80, 60), (130, 150, 210))

    k0, k1, conf = loader.match_semi_dense("loftr", q_img, r_img)
    assert recorded["loftr_pretrained"] == LOFTR_PRETRAINED
    assert recorded["loftr_device"] == "cuda"
    assert recorded["loftr_eval"] is True
    assert recorded["loftr_image0_shape"] == (1, 1, 48, 64)
    assert recorded["loftr_image1_shape"] == (1, 1, 64, 80)
    assert recorded["loftr_image0_device"] == "cuda"
    assert k0.shape == (2, 2) and k0.dtype == np.float32
    assert k1.shape == (2, 2) and k1.dtype == np.float32
    assert conf.shape == (2,) and conf.dtype == np.float32

    # Non-multiple-of-8 dimensions are padded for LoFTR and out-of-bounds points filtered
    odd_q = Image.new("RGB", (65, 50), (120, 140, 200))
    odd_r = Image.new("RGB", (80, 60), (130, 150, 210))
    ok0, ok1, oconf = loader.match_semi_dense("loftr", odd_q, odd_r)
    assert recorded["loftr_image0_shape"] == (1, 1, 56, 72)
    assert ok0.shape == (2, 2) and ok1.shape == (2, 2) and oconf.shape == (2,)

    ek0, ek1, escores = loader.match_semi_dense("efficientloftr", q_img, r_img)
    assert recorded["eff_proc_id"] == EFFICIENTLOFTR_MODEL_ID
    assert recorded["eff_model_id"] == EFFICIENTLOFTR_MODEL_ID
    assert recorded["eff_model_device"] == "cuda"
    assert recorded["eff_model_eval"] is True
    assert recorded["eff_inputs_device"] == "cuda"
    assert recorded["eff_target_sizes"] == [[(48, 64), (60, 80)]]
    assert recorded["eff_threshold"] == 0.0
    assert ek0.shape == (2, 2) and ek0.dtype == np.float32
    assert ek1.shape == (2, 2) and ek1.dtype == np.float32
    assert escores.shape == (2,) and escores.dtype == np.float32

    loader.reset_peak_vram()
    assert cuda_state["reset_calls"] == 1
    assert loader.get_peak_vram_mb() == 1500.0

    # CPU fallback returns None for peak VRAM
    cpu_loader = RealModelLoader()
    cuda_state["available"] = False
    cpu_loader.reset_peak_vram()
    assert cpu_loader.get_peak_vram_mb() is None


def test_semi_dense_foreground_crop_mask_filtering_swatch_bypass_and_npz_cache(
    tmp_path: Path,
) -> None:
    from vision_sidecar.pipeline import decode_semi_dense_payload

    data_dir = tmp_path / "data"
    ref_dir = tmp_path / "reference_images"
    make_motif_garment_on_white_png(ref_dir / "motif" / "garment.png", size=(200, 160))
    make_motif_garment_on_white_png(ref_dir / "motif" / "fabric_swatch.png", size=(200, 160))

    class DiamondMaskStubLoader(StubModelLoader):
        def predict_foreground_mask(self, image: Image.Image) -> np.ndarray:
            self.mask_calls += 1
            h, w = image.size[1], image.size[0]
            yy, xx = np.ogrid[:h, :w]
            dist = np.abs(xx - w / 2.0) / (w / 4.0) + np.abs(yy - h / 2.0) / (h / 4.0)
            return (dist <= 1.0).astype(np.float32)

    loader = DiamondMaskStubLoader()
    loader.include_background_keypoints = True
    client = TestClient(create_app(model_loader=loader, data_dir=data_dir))
    res = client.post(
        "/index",
        json={"referenceDir": str(ref_dir), "includeSemiDenseCrop": True},
    )
    assert res.status_code == 200

    archive_file = data_dir / "vision" / "reference-index.npz"
    with np.load(archive_file) as archive:
        sd_keys = [k for k in archive.files if k.endswith("__sdcrop")]
        assert len(sd_keys) == 2
        for k in sd_keys:
            assert archive[k].dtype == np.uint8

    # Reload in fresh app instance without re-encoding
    loader2 = DiamondMaskStubLoader()
    loader2.include_background_keypoints = True
    client2 = TestClient(create_app(model_loader=loader2, data_dir=data_dir))
    res_reload = client2.post(
        "/index",
        json={"referenceDir": str(ref_dir), "includeSemiDenseCrop": True},
    )
    assert res_reload.json()["skippedCount"] == 2
    assert loader2.embed_calls == 0

    with Image.open(ref_dir / "motif" / "garment.png") as g_img:
        garment_b64 = encode_image_base64(g_img.copy())
    with Image.open(ref_dir / "motif" / "fabric_swatch.png") as s_img:
        swatch_b64 = encode_image_base64(s_img.copy())

    score_res = client2.post(
        "/score",
        json={
            "referenceDir": str(ref_dir),
            "matcherMode": "loftr",
            "returnEmbeddings": True,
            "listings": [
                {
                    "listingKey": "ebay:garment",
                    "photos": [
                        {
                            "photoIndex": 0,
                            "photoUrl": "https://img.example.com/garment.png",
                            "imageBase64": garment_b64,
                        }
                    ],
                },
                {
                    "listingKey": "ebay:swatch",
                    "photos": [
                        {
                            "photoIndex": 0,
                            "photoUrl": "https://img.example.com/swatch.png",
                            "imageBase64": swatch_b64,
                        }
                    ],
                },
            ],
        },
    )
    assert score_res.status_code == 200
    body = score_res.json()
    for q_size, r_size in loader2.last_semi_dense_crop_sizes:
        assert 512 <= max(q_size) <= 640
        assert 512 <= max(r_size) <= 640

    garment_match = body["results"]["ebay:garment"]
    swatch_match = body["results"]["ebay:swatch"]
    assert garment_match["localMatcher"] == "LoFTR"
    assert swatch_match["localMatcher"] == "LoFTR"
    # Swatch retains grid + corner correspondences (> 64); garment filters background corners (< 64)
    assert swatch_match["localMatchCount"] >= 65
    assert 0 < garment_match["localMatchCount"] < 64

    # Verify S2C1 base64 payload round-trips without re-sending imageBase64
    garment_emb = body["embeddings"]["https://img.example.com/garment.png"]
    payload_b64 = garment_emb["stage2PayloadBase64"]
    assert isinstance(payload_b64, str) and len(payload_b64) > 0
    decoded_crop = decode_semi_dense_payload(payload_b64)
    assert decoded_crop is not None
    assert 512 <= max(decoded_crop.image.size) <= 640
    assert decoded_crop.mask is not None

    embed_calls_before = loader2.embed_calls
    mask_calls_before = loader2.mask_calls
    rescore_res = client2.post(
        "/score",
        json={
            "referenceDir": str(ref_dir),
            "matcherMode": "efficientloftr",
            "listings": [
                {
                    "listingKey": "ebay:garment",
                    "photos": [
                        {
                            "photoIndex": 0,
                            "photoUrl": "https://img.example.com/garment.png",
                            "embedding": garment_emb,
                        }
                    ],
                }
            ],
        },
    )
    assert rescore_res.status_code == 200
    assert loader2.embed_calls == embed_calls_before
    assert loader2.mask_calls == mask_calls_before
    eff_match = rescore_res.json()["results"]["ebay:garment"]
    assert eff_match["localMatcher"] == "EfficientLoFTR"
    assert eff_match["localMatchCount"] == garment_match["localMatchCount"]
    assert abs(eff_match["localScore"] - garment_match["localScore"]) < 1e-3


def test_score_matcher_mode_overrides_stage1_floor_and_diagnostics(tmp_path: Path) -> None:
    data_dir = tmp_path / "data"
    ref_dir = tmp_path / "reference_images"
    make_motif_garment_on_white_png(ref_dir / "dino" / "ref.png", size=(96, 96))

    loader = StubModelLoader(cuda_available=True, gpu_name="NVIDIA GeForce RTX 5070 Ti")
    client = TestClient(create_app(model_loader=loader, data_dir=data_dir))
    # Default /index without includeSemiDenseCrop -> no __sdcrop yet
    assert client.post("/index", json={"referenceDir": str(ref_dir)}).status_code == 200
    with np.load(data_dir / "vision" / "reference-index.npz") as archive:
        assert not any(k.endswith("__sdcrop") for k in archive.files)

    with Image.open(ref_dir / "dino" / "ref.png") as q_img:
        q_b64 = encode_image_base64(q_img.copy())

    def _post_score(extra: dict[str, object]):
        return client.post(
            "/score",
            json={
                "referenceDir": str(ref_dir),
                "listings": [
                    {
                        "listingKey": "ebay:1",
                        "photos": [
                            {
                                "photoIndex": 0,
                                "photoUrl": "https://img.example.com/1.png",
                                "imageBase64": q_b64,
                            }
                        ],
                    }
                ],
                **extra,
            },
        )

    # 1. Default omitted matcherMode & includeDiagnostics -> ALIKED+LightGlue, no diagnostics
    res_default = _post_score({})
    assert res_default.status_code == 200
    body_default = res_default.json()
    assert "diagnostics" not in body_default
    assert body_default["results"]["ebay:1"]["localMatcher"] == "ALIKED+LightGlue"
    assert body_default["results"]["ebay:1"]["localScore"] is not None

    # 2. matcherMode="none" -> Stage 1 only
    match_calls_before = loader.local_match_calls
    sd_calls_before = loader.semi_dense_match_calls
    res_none = _post_score({"matcherMode": "none", "includeDiagnostics": True})
    assert res_none.status_code == 200
    body_none = res_none.json()
    assert body_none["results"]["ebay:1"]["localScore"] is None
    assert body_none["results"]["ebay:1"]["localMatcher"] is None
    assert body_none["results"]["ebay:1"]["localMatchCount"] is None
    assert loader.local_match_calls == match_calls_before
    assert loader.semi_dense_match_calls == sd_calls_before
    assert body_none["diagnostics"]["matcherMode"] == "none"
    assert body_none["diagnostics"]["matcherName"] is None
    assert body_none["diagnostics"]["elapsedMs"] >= 0
    assert body_none["diagnostics"]["peakVramMb"] == 1420.5
    assert "ebay:1" in body_none["diagnostics"]["perListingLatencyMs"]

    # 3. matcherMode="loftr" lazily populates __sdcrop and returns LoFTR diagnostics
    res_loftr = _post_score({"matcherMode": "loftr", "includeDiagnostics": True})
    assert res_loftr.status_code == 200
    body_loftr = res_loftr.json()
    assert body_loftr["results"]["ebay:1"]["localMatcher"] == "LoFTR"
    assert body_loftr["results"]["ebay:1"]["localScore"] > 0.0
    assert body_loftr["results"]["ebay:1"]["localMatchCount"] > 0
    assert body_loftr["diagnostics"]["matcherMode"] == "loftr"
    assert body_loftr["diagnostics"]["matcherName"] == "LoFTR"
    with np.load(data_dir / "vision" / "reference-index.npz") as archive:
        assert any(k.endswith("__sdcrop") for k in archive.files)

    # 4. stage1Floor=0.9999 (Wait: exact match scores 1.0, so use 1.01 to force bypass)
    sd_calls_before = loader.semi_dense_match_calls
    res_floor = _post_score({"matcherMode": "efficientloftr", "stage1Floor": 1.01})
    assert res_floor.status_code == 200
    assert res_floor.json()["results"]["ebay:1"]["localScore"] is None
    assert res_floor.json()["results"]["ebay:1"]["localMatcher"] == "EfficientLoFTR"
    assert loader.semi_dense_match_calls == sd_calls_before

    # 5. Invalid matcherMode -> 422
    res_invalid = _post_score({"matcherMode": "unknown_matcher"})
    assert res_invalid.status_code == 422

    # 6. CPU loader reports peakVramMb as None
    cpu_client = TestClient(
        create_app(model_loader=StubModelLoader(cuda_available=False), data_dir=tmp_path / "cpu")
    )
    assert cpu_client.post("/index", json={"referenceDir": str(ref_dir)}).status_code == 200
    res_cpu = cpu_client.post(
        "/score",
        json={
            "referenceDir": str(ref_dir),
            "matcherMode": "loftr",
            "includeDiagnostics": True,
            "listings": [
                {
                    "listingKey": "ebay:1",
                    "photos": [
                        {
                            "photoIndex": 0,
                            "photoUrl": "https://img.example.com/1.png",
                            "imageBase64": q_b64,
                        }
                    ],
                }
            ],
        },
    )
    assert res_cpu.status_code == 200
    assert res_cpu.json()["diagnostics"]["peakVramMb"] is None
