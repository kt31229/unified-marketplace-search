"""Persistent disk Reference Index store keyed by relativePath, sha256, and pipelineVersion."""

from __future__ import annotations

import hashlib
import json
import os
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np

from vision_sidecar.models import PIPELINE_VERSION

IMAGE_EXTENSIONS = {".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp"}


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
    """Resolve the persistent Reference Index JSON file path."""
    if index_path is not None:
        return Path(index_path).resolve()
    base_dir = Path(data_dir).resolve() if data_dir is not None else resolve_default_data_dir()
    return base_dir / "vision" / "reference-index.json"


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

    def to_record(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "targetId": self.target_id,
            "targetName": self.target_name,
            "relativePath": self.relative_path,
            "sha256": self.sha256,
            "pipelineVersion": self.pipeline_version,
            "isSwatch": self.is_swatch,
            "masked": self.masked,
            "patchFeatures": self.patch_features.tolist(),
            "labHist": self.lab_hist.tolist(),
        }

    @classmethod
    def from_record(cls, record: dict[str, Any]) -> IndexedReferenceImage:
        return cls(
            id=str(record["id"]),
            target_id=str(record["targetId"]),
            target_name=str(record["targetName"]),
            relative_path=str(record["relativePath"]),
            sha256=str(record["sha256"]),
            pipeline_version=str(record["pipelineVersion"]),
            is_swatch=bool(record["isSwatch"]),
            masked=bool(record["masked"]),
            patch_features=np.asarray(record["patchFeatures"], dtype=np.float32),
            lab_hist=np.asarray(record["labHist"], dtype=np.float32),
        )


class ReferenceIndexStore:
    """Manages loading, incremental reconciliation, and atomic persistence of the Reference Index."""

    def __init__(self, index_file: Path) -> None:
        self.index_file = index_file
        self.reference_dir: str | None = None
        self.entries: dict[str, IndexedReferenceImage] = {}
        self._load()

    def _load(self) -> None:
        if not self.index_file.exists():
            return
        try:
            raw = json.loads(self.index_file.read_text(encoding="utf-8"))
        except Exception:
            return
        if not isinstance(raw, dict):
            return
        raw_ref_dir = raw.get("referenceDir")
        self.reference_dir = (
            str(raw_ref_dir) if isinstance(raw_ref_dir, str) and raw_ref_dir else None
        )
        records = raw.get("images", [])
        if not isinstance(records, list):
            return
        loaded: dict[str, IndexedReferenceImage] = {}
        for rec in records:
            if not isinstance(rec, dict):
                continue
            try:
                entry = IndexedReferenceImage.from_record(rec)
                loaded[entry.relative_path] = entry
            except Exception:
                continue
        self.entries = loaded

    def save(self) -> None:
        self.index_file.parent.mkdir(parents=True, exist_ok=True)
        payload = {
            "pipelineVersion": PIPELINE_VERSION,
            "referenceDir": self.reference_dir,
            "images": [
                self.entries[k].to_record() for k in sorted(self.entries.keys())
            ],
        }
        tmp_path = self.index_file.with_suffix(".tmp")
        tmp_path.write_text(json.dumps(payload), encoding="utf-8")
        os.replace(tmp_path, self.index_file)

    def count_summary(self) -> tuple[int, int]:
        """Return (indexImageCount, indexTargetCount)."""
        target_ids = {entry.target_id for entry in self.entries.values()}
        return len(self.entries), len(target_ids)
