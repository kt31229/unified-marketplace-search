"""Offline tests for Stage 2 ALIKED+LightGlue local feature extraction and reranking."""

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
    make_garment_on_white_png,
    make_motif_garment_on_white_png,
    make_textured_swatch_png,
)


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


def test_stage2_foreground_crop_mask_filtering_and_swatch_bypass(tmp_path: Path) -> None:
    from vision_sidecar.index_store import ReferenceIndexStore, resolve_index_path

    data_dir = tmp_path / "data"
    ref_dir = tmp_path / "reference_images"
    make_motif_garment_on_white_png(ref_dir / "motif" / "garment.png", size=(200, 160))
    make_textured_swatch_png(
        ref_dir / "motif" / "fabric_swatch.png", (60, 120, 200), size=(200, 160)
    )

    loader = DiamondMaskStubLoader()
    loader.include_background_keypoints = True
    client = TestClient(create_app(model_loader=loader, data_dir=data_dir))
    res = client.post("/index", json={"referenceDir": str(ref_dir)})
    assert res.status_code == 200

    assert len(loader.last_local_crop_sizes) == 2
    for w, h in loader.last_local_crop_sizes:
        assert 512 <= max(w, h) <= 640

    store = ReferenceIndexStore(resolve_index_path(data_dir=data_dir))
    garment_entry = store.entries["motif/garment.png"]
    swatch_entry = store.entries["motif/fabric_swatch.png"]

    assert garment_entry.is_swatch is False
    assert swatch_entry.is_swatch is True
    assert swatch_entry.local_keypoints is not None
    assert garment_entry.local_keypoints is not None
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

    img_low = Image.new("RGB", (64, 64), (255, 255, 255))
    arr_g = np.asarray(img_low, dtype=np.uint8).copy()
    arr_g[16:48, 16:48] = (0, 0, 10)
    img_low = Image.fromarray(arr_g, mode="RGB")

    res = client.post(
        "/score",
        json={
            "referenceDir": str(ref_dir),
            "activeTargetIds": ["dino"],
            "matcherMode": "aliked_lightglue",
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

    with Image.open(ref_dir / "plaid" / "Red_texture_plaid.png") as tex_img:
        tex_b64 = encode_image_base64(tex_img.copy())
    res_tex = client.post(
        "/score",
        json={
            "referenceDir": str(ref_dir),
            "activeTargetIds": ["plaid"],
            "matcherMode": "aliked_lightglue",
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
            "matcherMode": "aliked_lightglue",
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
    assert loader.local_match_calls == 5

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

    class RerankStubLoader(StubModelLoader):
        def extract_patch_embeddings(
            self, image: Image.Image, mask: np.ndarray | None = None
        ) -> np.ndarray:
            self.embed_calls += 1
            arr = np.asarray(image.convert("RGB"), dtype=np.float32)
            h, w, _ = arr.shape
            center_r = float(arr[h // 2, w // 2, 0])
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
                descs = np.eye(n, dtype=np.float32) * -1.0
                for idx in [0, 21, 42, 63]:
                    descs[idx, idx] = 1.0
            else:
                descs = np.eye(n, dtype=np.float32)
                if 190 <= center_r <= 210:
                    kps = np.stack([ys, w - xs], axis=1).astype(np.float32)
            return kps, descs, np.full((n,), 0.9, dtype=np.float32)

    loader = RerankStubLoader()
    client = TestClient(create_app(model_loader=loader, data_dir=data_dir))
    assert client.post("/index", json={"referenceDir": str(ref_dir)}).status_code == 200

    true_img = Image.new("RGB", (64, 64), (255, 255, 255))
    arr_t = np.asarray(true_img, dtype=np.uint8).copy()
    arr_t[16:48, 16:48] = (200, 120, 120)
    true_b64 = encode_image_base64(Image.fromarray(arr_t, mode="RGB"))

    false_img = Image.new("RGB", (64, 64), (255, 255, 255))
    arr_f = np.asarray(false_img, dtype=np.uint8).copy()
    arr_f[16:48, 16:48] = (100, 120, 120)
    false_b64 = encode_image_base64(Image.fromarray(arr_f, mode="RGB"))

    score_res = client.post(
        "/score",
        json={
            "referenceDir": str(ref_dir),
            "matcherMode": "aliked_lightglue",
            "stage2Tau": 15.0,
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

    assert false_match["localMatcher"] == "ALIKED+LightGlue"
    assert false_match["localScore"] == 0.0
    assert false_match["localMatchCount"] == 0
    assert false_match["score"] < 0.60

    true_emb = body["embeddings"]["https://img.example.com/true.png"]
    assert isinstance(true_emb["stage2PayloadBase64"], str)
    assert len(true_emb["stage2PayloadBase64"]) > 0

    extract_calls_before = loader.local_extract_calls
    rescore_res = client.post(
        "/score",
        json={
            "referenceDir": str(ref_dir),
            "matcherMode": "aliked_lightglue",
            "stage2Tau": 15.0,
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


def test_stage2_demoted_shortlist_not_overridden_by_unevaluated_reference(
    tmp_path: Path,
) -> None:
    data_dir = tmp_path / "data"
    ref_dir = tmp_path / "reference_images"
    for idx in range(7):
        make_garment_on_white_png(
            ref_dir / f"target-{idx}" / "ref.png",
            garment_color=(120, 140, 160),
            size=(64, 64),
        )

    class ZeroMatchShortlistStubLoader(StubModelLoader):
        def extract_patch_embeddings(
            self, image: Image.Image, mask: np.ndarray | None = None
        ) -> np.ndarray:
            self.embed_calls += 1
            arr = np.asarray(image.convert("RGB"), dtype=np.float32)
            h, w, _ = arr.shape
            center_r = float(arr[h // 2, w // 2, 0])
            # Query has slightly rotated embedding so Stage 1 ~0.88 (well above 0.60, below 1.0)
            if center_r >= 190.0:
                base = np.array([0.88, 0.47, 0.0, 0.0], dtype=np.float32)
            else:
                base = np.array([1.0, 0.0, 0.0, 0.0], dtype=np.float32)
            return np.tile(base / np.linalg.norm(base), (8, 1)).astype(np.float32)

        def extract_local_features(
            self, image: Image.Image
        ) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
            self.local_extract_calls += 1
            w, h = image.size
            n = 64
            xs = np.linspace(0.2 * w, 0.8 * w, n)
            ys = np.linspace(0.2 * h, 0.8 * h, n)
            kps = np.stack([xs, ys], axis=1).astype(np.float32)
            descs = np.eye(n, dtype=np.float32)
            return kps, descs, np.full((n,), 0.9, dtype=np.float32)

        def match_local_features(
            self,
            query_keypoints: np.ndarray,
            query_descriptors: np.ndarray,
            query_size: tuple[int, int],
            ref_keypoints: np.ndarray,
            ref_descriptors: np.ndarray,
            ref_size: tuple[int, int],
        ) -> tuple[np.ndarray, np.ndarray]:
            self.local_match_calls += 1
            return np.zeros((0, 2), dtype=np.int32), np.zeros((0,), dtype=np.float32)

    loader = ZeroMatchShortlistStubLoader()
    client = TestClient(create_app(model_loader=loader, data_dir=data_dir))
    assert client.post("/index", json={"referenceDir": str(ref_dir)}).status_code == 200

    query_img = Image.new("RGB", (64, 64), (255, 255, 255))
    arr_q = np.asarray(query_img, dtype=np.uint8).copy()
    arr_q[16:48, 16:48] = (200, 140, 160)
    query_b64 = encode_image_base64(Image.fromarray(arr_q, mode="RGB"))

    res = client.post(
        "/score",
        json={
            "referenceDir": str(ref_dir),
            "matcherMode": "aliked_lightglue",
            "listings": [
                {
                    "listingKey": "ebay:shortlist-neg",
                    "photos": [
                        {
                            "photoIndex": 0,
                            "photoUrl": "https://img.example.com/neg.png",
                            "imageBase64": query_b64,
                        }
                    ],
                }
            ],
        },
    )
    assert res.status_code == 200
    match = res.json()["results"]["ebay:shortlist-neg"]
    assert loader.local_match_calls == 5
    assert match["localScore"] == 0.0
    assert match["localMatchCount"] == 0
    assert match["score"] < 0.65
