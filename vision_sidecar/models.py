"""Model loader boundary for BiRefNet foreground segmentation and DINOv2-Large patch embeddings."""

from __future__ import annotations

import os
from pathlib import Path
from typing import Any, Protocol

import numpy as np
from PIL import Image

PIPELINE_VERSION = "birefnet-dinov2-vitl14-reg-lab-aliked-v3"
BIREFNET_MODEL_ID = "ZhengPeng7/BiRefNet"
DINOV2_MODEL_ID = "facebook/dinov2-with-registers-large"
STAGE2_MATCHER_ALIKED = "ALIKED+LightGlue"
ALIKED_MODEL_NAME = "aliked-n16"
ALIKED_MAX_KEYPOINTS = 512


class VisionModels(Protocol):
    """Protocol for real and stub vision model loaders."""

    def ensure_loaded(self) -> None:
        """Load underlying vision models if not already loaded."""

    def get_status(self) -> dict[str, object]:
        """Return current device, CUDA, and model-loading status."""

    def predict_foreground_mask(self, image: Image.Image) -> np.ndarray:
        """Predict a [H, W] float32 foreground probability mask in [0, 1]."""

    def extract_patch_embeddings(
        self, image: Image.Image, mask: np.ndarray | None = None
    ) -> np.ndarray:
        """Extract L2-normalized [N_patches, D] float32 foreground patch embeddings."""

    def extract_local_features(
        self, image: Image.Image
    ) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
        """Extract (keypoints [N, 2], descriptors [N, D], keypoint_scores [N]) in pixel coords."""

    def match_local_features(
        self,
        query_keypoints: np.ndarray,
        query_descriptors: np.ndarray,
        query_size: tuple[int, int],
        ref_keypoints: np.ndarray,
        ref_descriptors: np.ndarray,
        ref_size: tuple[int, int],
    ) -> tuple[np.ndarray, np.ndarray]:
        """Match local features, returning (matches [M, 2] int32, scores [M] float32)."""


def _get_model_dtype(model: Any) -> Any:
    """Return the first parameter dtype of a PyTorch model when available."""
    params = getattr(model, "parameters", None)
    if not callable(params):
        return None
    first_param = next(iter(params()), None)
    return getattr(first_param, "dtype", None)


class RealModelLoader:
    """Lazily loads BiRefNet and DINOv2-Large with registers onto CUDA or CPU."""

    def __init__(self, hf_cache_dir: str | Path | None = None) -> None:
        self._hf_cache_dir = (
            str(hf_cache_dir)
            if hf_cache_dir is not None
            else os.environ.get("UMS_HF_CACHE_DIR") or os.environ.get("HF_HOME")
        )
        self._models_loaded = False
        self._loading = False
        self._error_message: str | None = None
        self._device: str | None = None
        self._cuda_available: bool | None = None
        self._gpu_name: str | None = None
        self._birefnet: Any = None
        self._dinov2_processor: Any = None
        self._dinov2: Any = None
        self._stage2_loaded = False
        self._aliked: Any = None
        self._lightglue: Any = None

    def _detect_device(self) -> None:
        if self._device is not None:
            return
        try:
            import torch

            cuda_ok = bool(torch.cuda.is_available())
            self._cuda_available = cuda_ok
            self._device = "cuda" if cuda_ok else "cpu"
            self._gpu_name = torch.cuda.get_device_name(0) if cuda_ok else None
        except Exception as exc:  # pragma: no cover - only when torch missing
            self._cuda_available = False
            self._device = "cpu"
            self._gpu_name = None
            self._error_message = str(exc)

    def get_status(self) -> dict[str, object]:
        self._detect_device()
        status = "ready" if self._models_loaded else ("loading" if self._loading else "ready")
        if self._error_message and not self._models_loaded:
            status = "error"
        return {
            "status": status,
            "device": self._device or "cpu",
            "gpuName": self._gpu_name,
            "cudaAvailable": bool(self._cuda_available),
            "modelsLoaded": self._models_loaded,
            "errorMessage": self._error_message,
        }

    def ensure_loaded(self) -> None:
        if self._models_loaded:
            return
        self._loading = True
        self._error_message = None
        try:
            self._detect_device()
            import torch
            from transformers import AutoImageProcessor, AutoModel, AutoModelForImageSegmentation

            cache_kwargs = {"cache_dir": self._hf_cache_dir} if self._hf_cache_dir else {}
            torch_dtype = torch.float16 if self._device == "cuda" else torch.float32

            self._birefnet = AutoModelForImageSegmentation.from_pretrained(
                BIREFNET_MODEL_ID,
                trust_remote_code=True,
                dtype=torch_dtype,
                **cache_kwargs,
            ).to(self._device)
            self._birefnet.eval()

            self._dinov2_processor = AutoImageProcessor.from_pretrained(
                DINOV2_MODEL_ID,
                **cache_kwargs,
            )
            self._dinov2 = AutoModel.from_pretrained(
                DINOV2_MODEL_ID,
                dtype=torch_dtype,
                **cache_kwargs,
            ).to(self._device)
            self._dinov2.eval()
            self._models_loaded = True
        except Exception as exc:
            self._error_message = str(exc)
            raise
        finally:
            self._loading = False

    def predict_foreground_mask(self, image: Image.Image) -> np.ndarray:
        self.ensure_loaded()
        import torch
        from torchvision import transforms

        rgb = image.convert("RGB")
        orig_w, orig_h = rgb.size
        transform = transforms.Compose(
            [
                transforms.Resize((1024, 1024)),
                transforms.ToTensor(),
                transforms.Normalize([0.485, 0.456, 0.406], [0.229, 0.224, 0.225]),
            ]
        )
        birefnet_dtype = _get_model_dtype(self._birefnet)
        tensor = transform(rgb).unsqueeze(0)
        tensor = (
            tensor.to(device=self._device, dtype=birefnet_dtype)
            if birefnet_dtype is not None
            else tensor.to(self._device)
        )
        with torch.no_grad():
            preds = self._birefnet(tensor)[-1].sigmoid().float().cpu()
        pred_mask = preds[0].squeeze().numpy().astype(np.float32)
        mask_img = Image.fromarray((np.clip(pred_mask, 0.0, 1.0) * 255).astype(np.uint8))
        resized = mask_img.resize((orig_w, orig_h), Image.Resampling.BILINEAR)
        return np.asarray(resized, dtype=np.float32) / 255.0

    def extract_patch_embeddings(
        self, image: Image.Image, mask: np.ndarray | None = None
    ) -> np.ndarray:
        self.ensure_loaded()
        import torch

        rgb = image.convert("RGB")
        inputs = self._dinov2_processor(images=rgb, return_tensors="pt")
        dinov2_dtype = _get_model_dtype(self._dinov2)
        raw_pixels = inputs["pixel_values"]
        pixel_values = (
            raw_pixels.to(device=self._device, dtype=dinov2_dtype)
            if dinov2_dtype is not None
            else raw_pixels.to(self._device)
        )

        with torch.no_grad():
            outputs = self._dinov2(pixel_values=pixel_values)

        num_registers = int(getattr(self._dinov2.config, "num_register_tokens", 4))
        patch_tokens = outputs.last_hidden_state[0, 1 + num_registers :, :].float().cpu().numpy()

        if mask is not None:
            num_patches = patch_tokens.shape[0]
            grid_size = int(round(np.sqrt(num_patches)))
            if grid_size * grid_size == num_patches:
                mask_u8 = (np.clip(mask, 0.0, 1.0) * 255).astype(np.uint8)
                grid_mask = (
                    np.asarray(
                        Image.fromarray(mask_u8).resize(
                            (grid_size, grid_size), Image.Resampling.BILINEAR
                        ),
                        dtype=np.float32,
                    ).reshape(-1)
                    / 255.0
                )
                fg_indices = np.where(grid_mask >= 0.5)[0]
                if len(fg_indices) > 0:
                    patch_tokens = patch_tokens[fg_indices]

        norms = np.linalg.norm(patch_tokens, axis=1, keepdims=True)
        norms = np.where(norms > 1e-8, norms, 1.0)
        return (patch_tokens / norms).astype(np.float32)

    def ensure_stage2_loaded(self) -> None:
        """Lazily load ALIKED and LightGlue onto CUDA (with CPU fallback) in float32."""
        if self._stage2_loaded:
            return
        self._detect_device()
        import kornia.feature as KF
        import torch

        device_name = self._device or "cpu"
        target_device = torch.device(device_name)
        self._aliked = KF.ALIKED.from_pretrained(
            ALIKED_MODEL_NAME,
            max_num_keypoints=ALIKED_MAX_KEYPOINTS,
            device=target_device,
        )
        self._lightglue = KF.LightGlue(features="aliked").to(target_device).eval()
        self._stage2_loaded = True

    def extract_local_features(
        self, image: Image.Image
    ) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
        """Extract ALIKED keypoints, descriptors, and scores as float32 NumPy arrays."""
        self.ensure_stage2_loaded()
        import torch

        rgb = image.convert("RGB")
        arr = np.asarray(rgb, dtype=np.float32) / 255.0
        chw = np.ascontiguousarray(arr.transpose(2, 0, 1))
        tensor = torch.from_numpy(chw).unsqueeze(0).to(device=self._device, dtype=torch.float32)

        with torch.no_grad():
            feats = self._aliked(tensor)[0]

        keypoints = feats.keypoints.detach().float().cpu().numpy().astype(np.float32)
        descriptors = feats.descriptors.detach().float().cpu().numpy().astype(np.float32)
        scores = feats.keypoint_scores.detach().float().cpu().numpy().astype(np.float32)
        return keypoints, descriptors, scores

    def match_local_features(
        self,
        query_keypoints: np.ndarray,
        query_descriptors: np.ndarray,
        query_size: tuple[int, int],
        ref_keypoints: np.ndarray,
        ref_descriptors: np.ndarray,
        ref_size: tuple[int, int],
    ) -> tuple[np.ndarray, np.ndarray]:
        """Match ALIKED keypoints/descriptors with LightGlue."""
        if len(query_keypoints) == 0 or len(ref_keypoints) == 0:
            return np.zeros((0, 2), dtype=np.int32), np.zeros((0,), dtype=np.float32)

        self.ensure_stage2_loaded()
        import torch

        device = self._device or "cpu"

        def _to_batch_tensor(arr: np.ndarray) -> Any:
            return (
                torch.from_numpy(np.ascontiguousarray(arr, dtype=np.float32))
                .unsqueeze(0)
                .to(device=device, dtype=torch.float32)
            )

        kp0 = _to_batch_tensor(query_keypoints)
        desc0 = _to_batch_tensor(query_descriptors)
        size0 = torch.tensor(
            [[float(query_size[0]), float(query_size[1])]], dtype=torch.float32, device=device
        )

        kp1 = _to_batch_tensor(ref_keypoints)
        desc1 = _to_batch_tensor(ref_descriptors)
        size1 = torch.tensor(
            [[float(ref_size[0]), float(ref_size[1])]], dtype=torch.float32, device=device
        )

        data = {
            "image0": {"keypoints": kp0, "descriptors": desc0, "image_size": size0},
            "image1": {"keypoints": kp1, "descriptors": desc1, "image_size": size1},
        }
        with torch.no_grad():
            out = self._lightglue(data)

        matches = out["matches"][0].detach().cpu().numpy().astype(np.int32)
        scores = out["scores"][0].detach().float().cpu().numpy().astype(np.float32)
        return matches, scores
