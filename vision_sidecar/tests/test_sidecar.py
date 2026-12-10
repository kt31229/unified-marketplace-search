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
        assert len(tensor_keys) == 4
        for key in tensor_keys:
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
        assert health["pipelineVersion"] == "birefnet-dinov2-vitl14-reg-lab-v2"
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
