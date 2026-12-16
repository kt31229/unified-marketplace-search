"""Persistent disk Reference Index store using a JSON manifest + binary .npz tensor archive."""

from __future__ import annotations

import hashlib
import json
import os
import uuid
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np

from vision_sidecar.models import PIPELINE_VERSION

IMAGE_EXTENSIONS = {".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp"}
INDEX_FORMAT_VERSION = 2
ARCHIVE_TOKEN_KEY = "__archive_token__"


def resolve_default_data_dir() -> Path:
    """Resolve %LOCALAPPDATA%\\unified-marketplace-search (or UMS_DATA_DIR / XDG fallback)."""
    override = os.environ.get("UMS_DATA_DIR", "").strip()
    if override:
        return Path(override).resolve()
    if os.name == "nt":
        local_app_data = os.environ.get("LOCALAPPDATA", "").strip()
        base = Path(local_app_data) if local_app_data else Path.home() / "AppData" / "Local"
        return base / "unified-marketplace-search"
    xdg_data = os.environ.get("XDG_DATA_HOME", "").strip()
    base = Path(xdg_data) if xdg_data else Path.home() / ".local" / "share"
    return base / "unified-marketplace-search"


def resolve_index_path(
    data_dir: str | Path | None = None, index_path: str | Path | None = None
) -> Path:
    """Resolve the persistent Reference Index JSON manifest path."""
    if index_path is not None:
        return Path(index_path).resolve()
    base_dir = Path(data_dir).resolve() if data_dir is not None else resolve_default_data_dir()
    return base_dir / "vision" / "reference-index.json"


def resolve_archive_path(index_file: Path) -> Path:
    """Resolve the companion binary .npz tensor archive path for a manifest file."""
    if index_file.suffix.lower() == ".npz":
        return index_file.with_name(f"{index_file.name}.npz")
    return index_file.with_suffix(".npz")


def _tensor_keys(tensor_key: str) -> tuple[str, str]:
    """Return the (patch_key, lab_key) archive names for a Reference Image tensor key."""
    return f"{tensor_key}__patch", f"{tensor_key}__lab"


def _stage2_tensor_keys(tensor_key: str) -> tuple[str, str]:
    """Return the (local_keypoints_key, local_descriptors_key) archive names."""
    return f"{tensor_key}__lkp", f"{tensor_key}__ldesc"


def _semi_dense_tensor_key(tensor_key: str) -> str:
    """Return the optional semi-dense crop archive name."""
    return f"{tensor_key}__sdcrop"


def _atomic_write(target_path: Path, write_fn: Callable[[Path], Any]) -> None:
    """Write to a sibling temp path and atomically replace target_path, cleaning up on failure."""
    tmp_path = target_path.with_name(f"{target_path.name}.tmp")
    try:
        write_fn(tmp_path)
        os.replace(tmp_path, target_path)
    except Exception:
        tmp_path.unlink(missing_ok=True)
        raise


def compute_sha256(file_path: Path) -> str:
    """Compute hex SHA-256 digest of a file."""
    hasher = hashlib.sha256()
    with file_path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(65536), b""):
            hasher.update(chunk)
    return hasher.hexdigest()


@dataclass
class IndexedReferenceImage:
    """Single indexed Reference Image entry stored in the Reference Index."""

    id: str
    target_id: str
    target_name: str
    relative_path: str
    sha256: str
    pipeline_version: str
    is_swatch: bool
    masked: bool
    patch_features: np.ndarray
    lab_hist: np.ndarray
    local_reliability: float = 0.0
    local_keypoints: np.ndarray | None = None
    local_descriptors: np.ndarray | None = None
    local_image_size: tuple[int, int] = (0, 0)
    semi_dense_crop: bytes | None = None

    def to_manifest_record(self, tensor_key: str) -> dict[str, Any]:
        return {
            "id": self.id,
            "targetId": self.target_id,
            "targetName": self.target_name,
            "relativePath": self.relative_path,
            "sha256": self.sha256,
            "pipelineVersion": self.pipeline_version,
            "isSwatch": self.is_swatch,
            "masked": self.masked,
            "localReliability": float(self.local_reliability),
            "localImageSize": [int(self.local_image_size[0]), int(self.local_image_size[1])],
            "tensorKey": tensor_key,
        }

    @classmethod
    def from_manifest_and_tensors(
        cls,
        record: dict[str, Any],
        patch_features: np.ndarray,
        lab_hist: np.ndarray,
        local_keypoints: np.ndarray,
        local_descriptors: np.ndarray,
        semi_dense_crop: bytes | None = None,
    ) -> IndexedReferenceImage:
        raw_size = record["localImageSize"]
        if not isinstance(raw_size, list) or len(raw_size) != 2:
            raise ValueError("Invalid localImageSize in manifest record")
        return cls(
            id=str(record["id"]),
            target_id=str(record["targetId"]),
            target_name=str(record["targetName"]),
            relative_path=str(record["relativePath"]),
            sha256=str(record["sha256"]),
            pipeline_version=str(record["pipelineVersion"]),
            is_swatch=bool(record["isSwatch"]),
            masked=bool(record["masked"]),
            patch_features=np.asarray(patch_features, dtype=np.float32),
            lab_hist=np.asarray(lab_hist, dtype=np.float32),
            local_reliability=float(record["localReliability"]),
            local_keypoints=np.asarray(local_keypoints, dtype=np.float32),
            local_descriptors=np.asarray(local_descriptors, dtype=np.float32),
            local_image_size=(int(raw_size[0]), int(raw_size[1])),
            semi_dense_crop=semi_dense_crop,
        )


class ReferenceIndexStore:
    """Loads, incrementally reconciles, and persists the Reference Index."""

    def __init__(self, index_file: Path) -> None:
        self.index_file = index_file
        self.archive_file = resolve_archive_path(index_file)
        self.reference_dir: str | None = None
        self.entries: dict[str, IndexedReferenceImage] = {}
        self._load()

    def _load(self) -> None:
        if not self.index_file.exists() or not self.archive_file.exists():
            return
        try:
            raw = json.loads(self.index_file.read_text(encoding="utf-8"))
        except Exception:
            return
        if not isinstance(raw, dict) or raw.get("formatVersion") != INDEX_FORMAT_VERSION:
            return
        expected_token = raw.get("archiveToken")
        if not isinstance(expected_token, str) or not expected_token:
            return
        records = raw.get("images", [])
        if not isinstance(records, list):
            return
        raw_ref_dir = raw.get("referenceDir")
        ref_dir = str(raw_ref_dir) if isinstance(raw_ref_dir, str) and raw_ref_dir else None

        loaded: dict[str, IndexedReferenceImage] = {}
        try:
            with np.load(self.archive_file, allow_pickle=False) as archive:
                archive_keys = set(archive.files)
                if ARCHIVE_TOKEN_KEY not in archive_keys:
                    return
                actual_token = bytes(archive[ARCHIVE_TOKEN_KEY].tobytes()).decode("ascii")
                if actual_token != expected_token:
                    return
                for rec in records:
                    if not isinstance(rec, dict):
                        continue
                    tensor_key = rec.get("tensorKey")
                    if not isinstance(tensor_key, str) or not tensor_key:
                        continue
                    patch_key, lab_key = _tensor_keys(tensor_key)
                    lkp_key, ldesc_key = _stage2_tensor_keys(tensor_key)
                    if (
                        patch_key not in archive_keys
                        or lab_key not in archive_keys
                        or lkp_key not in archive_keys
                        or ldesc_key not in archive_keys
                    ):
                        continue
                    try:
                        sd_key = _semi_dense_tensor_key(tensor_key)
                        sd_crop = (
                            bytes(archive[sd_key].tobytes()) if sd_key in archive_keys else None
                        )
                        entry = IndexedReferenceImage.from_manifest_and_tensors(
                            rec,
                            archive[patch_key],
                            archive[lab_key],
                            archive[lkp_key],
                            archive[ldesc_key],
                            semi_dense_crop=sd_crop,
                        )
                        loaded[entry.relative_path] = entry
                    except Exception:
                        continue
        except Exception:
            return

        self.reference_dir = ref_dir
        self.entries = loaded

    def save(self) -> None:
        self.index_file.parent.mkdir(parents=True, exist_ok=True)
        archive_token = uuid.uuid4().hex
        tensors: dict[str, np.ndarray] = {
            ARCHIVE_TOKEN_KEY: np.frombuffer(archive_token.encode("ascii"), dtype=np.uint8)
        }
        manifest_images: list[dict[str, Any]] = []
        for idx, key in enumerate(sorted(self.entries.keys())):
            entry = self.entries[key]
            tensor_key = f"img_{idx}"
            patch_key, lab_key = _tensor_keys(tensor_key)
            lkp_key, ldesc_key = _stage2_tensor_keys(tensor_key)
            tensors[patch_key] = np.asarray(entry.patch_features, dtype=np.float32)
            tensors[lab_key] = np.asarray(entry.lab_hist, dtype=np.float32)
            lkp = (
                entry.local_keypoints
                if entry.local_keypoints is not None
                else np.zeros((0, 2), dtype=np.float16)
            )
            ldesc = (
                entry.local_descriptors
                if entry.local_descriptors is not None
                else np.zeros((0, 0), dtype=np.float16)
            )
            tensors[lkp_key] = np.asarray(lkp, dtype=np.float16)
            tensors[ldesc_key] = np.asarray(ldesc, dtype=np.float16)
            if entry.semi_dense_crop is not None:
                tensors[_semi_dense_tensor_key(tensor_key)] = np.frombuffer(
                    entry.semi_dense_crop, dtype=np.uint8
                )
            manifest_images.append(entry.to_manifest_record(tensor_key))

        payload = {
            "formatVersion": INDEX_FORMAT_VERSION,
            "archiveToken": archive_token,
            "pipelineVersion": PIPELINE_VERSION,
            "referenceDir": self.reference_dir,
            "images": manifest_images,
        }

        def write_archive(tmp_path: Path) -> None:
            with tmp_path.open("wb") as fh:
                np.savez(fh, **tensors)  # type: ignore[arg-type]

        _atomic_write(self.archive_file, write_archive)
        _atomic_write(
            self.index_file,
            lambda tmp_path: tmp_path.write_text(json.dumps(payload), encoding="utf-8"),
        )

    def count_summary(self) -> tuple[int, int]:
        """Return (indexImageCount, indexTargetCount)."""
        target_ids = {entry.target_id for entry in self.entries.values()}
        return len(self.entries), len(target_ids)
