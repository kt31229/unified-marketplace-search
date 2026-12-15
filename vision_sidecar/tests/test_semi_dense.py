"""Offline tests for Stage 2 semi-dense matchers (LoFTR / EfficientLoFTR) and diagnostics."""

from __future__ import annotations

from pathlib import Path

import numpy as np
from fastapi.testclient import TestClient
from PIL import Image

from vision_sidecar.app import create_app
from vision_sidecar.tests.helpers import (
    DiamondMaskStubLoader,
    StubModelLoader,
    encode_image_base64,
    make_motif_garment_on_white_png,
)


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
    assert swatch_match["localMatchCount"] >= 65
    assert 0 < garment_match["localMatchCount"] < 64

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
    assert client.post("/index", json={"referenceDir": str(ref_dir)}).status_code == 200
    with np.load(data_dir / "vision" / "reference-index.npz") as archive:
        assert any(k.endswith("__sdcrop") for k in archive.files)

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

    res_default = _post_score({})
    assert res_default.status_code == 200
    body_default = res_default.json()
    assert "diagnostics" not in body_default
    assert body_default["results"]["ebay:1"]["localMatcher"] == "EfficientLoFTR"
    assert body_default["results"]["ebay:1"]["localScore"] is not None

    res_aliked = _post_score({"matcherMode": "aliked_lightglue"})
    assert res_aliked.status_code == 200
    assert res_aliked.json()["results"]["ebay:1"]["localMatcher"] == "ALIKED+LightGlue"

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

    sd_calls_before = loader.semi_dense_match_calls
    res_floor = _post_score({"matcherMode": "efficientloftr", "stage1Floor": 1.01})
    assert res_floor.status_code == 200
    assert res_floor.json()["results"]["ebay:1"]["localScore"] is None
    assert res_floor.json()["results"]["ebay:1"]["localMatcher"] == "EfficientLoFTR"
    assert loader.semi_dense_match_calls == sd_calls_before

    res_invalid = _post_score({"matcherMode": "unknown_matcher"})
    assert res_invalid.status_code == 422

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
