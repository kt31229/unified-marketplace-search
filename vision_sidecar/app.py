"""FastAPI HTTP sidecar bound strictly to 127.0.0.1."""

from __future__ import annotations

import argparse
import asyncio
import base64
import io
import os
import signal
import sys
import time
import traceback
from pathlib import Path
from typing import Any

import numpy as np
import uvicorn
from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse
from PIL import Image
from pydantic import BaseModel

from vision_sidecar.index_store import (
    IMAGE_EXTENSIONS,
    IndexedReferenceImage,
    ReferenceIndexStore,
    compute_sha256,
    resolve_index_path,
)
from vision_sidecar.models import PIPELINE_VERSION, RealModelLoader, VisionModels
from vision_sidecar.pipeline import VisionPipeline


class IndexRequest(BaseModel):
    referenceDir: str
    forceRebuild: bool = False


class PrecomputedEmbedding(BaseModel):
    patchFeatures: list[list[float]]
    labHist: list[float]


class ScorePhotoInput(BaseModel):
    photoIndex: int
    photoUrl: str
    imageBase64: str | None = None
    embedding: PrecomputedEmbedding | None = None


class ScoreListingInput(BaseModel):
    listingKey: str
    photos: list[ScorePhotoInput]


class ScoreRequest(BaseModel):
    referenceDir: str
    activeTargetIds: list[str] | None = None
    returnEmbeddings: bool = False
    listings: list[ScoreListingInput]


def _discover_reference_files(reference_dir: Path) -> list[tuple[Path, str, str, str]]:
    """Return sorted list of (abs_path, relative_posix_path, target_id, target_name)."""
    if not reference_dir.exists() or not reference_dir.is_dir():
        return []
    discovered: list[tuple[Path, str, str, str]] = []
    for entry in sorted(reference_dir.iterdir()):
        if entry.is_file() and entry.suffix.lower() in IMAGE_EXTENSIONS:
            rel_posix = entry.name
            discovered.append((entry, rel_posix, rel_posix, entry.stem))
        elif entry.is_dir():
            for child in sorted(entry.iterdir()):
                if child.is_file() and child.suffix.lower() in IMAGE_EXTENSIONS:
                    rel_posix = f"{entry.name}/{child.name}"
                    discovered.append((child, rel_posix, entry.name, entry.name))
    discovered.sort(key=lambda item: item[1])
    return discovered


def _build_targets_summary(entries: list[IndexedReferenceImage]) -> list[dict[str, Any]]:
    grouped: dict[str, dict[str, Any]] = {}
    for entry in sorted(entries, key=lambda e: e.relative_path):
        bucket = grouped.get(entry.target_id)
        if bucket is None:
            bucket = {
                "id": entry.target_id,
                "name": entry.target_name,
                "imageCount": 0,
                "swatchCount": 0,
                "images": [],
            }
            grouped[entry.target_id] = bucket
        bucket["imageCount"] += 1
        if entry.is_swatch:
            bucket["swatchCount"] += 1
        bucket["images"].append(
            {
                "id": entry.id,
                "relativePath": entry.relative_path,
                "isSwatch": entry.is_swatch,
                "masked": entry.masked,
                "sha256": entry.sha256,
            }
        )
    return [grouped[k] for k in sorted(grouped.keys())]


def create_app(
    *,
    model_loader: VisionModels | None = None,
    data_dir: str | Path | None = None,
    index_path: str | Path | None = None,
) -> FastAPI:
    """Create the FastAPI sidecar application with injectable model_loader and index path."""
    loader = model_loader or RealModelLoader()
    pipeline = VisionPipeline(loader)
    resolved_index_path = resolve_index_path(data_dir=data_dir, index_path=index_path)
    store = ReferenceIndexStore(resolved_index_path)

    app = FastAPI(title="Unified Marketplace Search Vision Sidecar", version="0.1.0")
    app.state.server = None

    @app.exception_handler(Exception)
    async def unhandled_exception_handler(_request: Request, exc: Exception) -> JSONResponse:
        traceback.print_exception(type(exc), exc, exc.__traceback__, file=sys.stderr)
        return JSONResponse(
            status_code=500,
            content={"detail": f"{type(exc).__name__}: {exc}"},
        )

    @app.get("/health")
    def health() -> dict[str, object]:
        status_info = loader.get_status()
        image_count, target_count = store.count_summary()
        return {
            "status": status_info["status"],
            "device": status_info["device"],
            "gpuName": status_info["gpuName"],
            "cudaAvailable": status_info["cudaAvailable"],
            "modelsLoaded": status_info["modelsLoaded"],
            "indexImageCount": image_count,
            "indexTargetCount": target_count,
            "pipelineVersion": PIPELINE_VERSION,
            "errorMessage": status_info.get("errorMessage"),
        }

    @app.post("/index")
    def index_references(req: IndexRequest) -> dict[str, object]:
        start = time.perf_counter()
        ref_dir = Path(req.referenceDir)
        discovered = _discover_reference_files(ref_dir)

        discovered_paths = {rel for _, rel, _, _ in discovered}
        existing_paths = set(store.entries.keys())
        removed_paths = existing_paths - discovered_paths
        removed_count = len(removed_paths)
        for rel in removed_paths:
            del store.entries[rel]

        indexed_count = 0
        skipped_count = 0

        for abs_path, rel_posix, target_id, target_name in discovered:
            sha256 = compute_sha256(abs_path)
            existing = store.entries.get(rel_posix)
            if (
                not req.forceRebuild
                and existing is not None
                and existing.sha256 == sha256
                and existing.pipeline_version == PIPELINE_VERSION
            ):
                skipped_count += 1
                continue

            with Image.open(abs_path) as img:
                encoded = pipeline.encode_image(img, rel_posix)

            store.entries[rel_posix] = IndexedReferenceImage(
                id=rel_posix,
                target_id=target_id,
                target_name=target_name,
                relative_path=rel_posix,
                sha256=sha256,
                pipeline_version=PIPELINE_VERSION,
                is_swatch=encoded.is_swatch,
                masked=encoded.masked,
                patch_features=encoded.patch_features,
                lab_hist=encoded.lab_hist,
            )
            indexed_count += 1

        store.reference_dir = str(ref_dir.resolve())
        store.save()
        targets = _build_targets_summary(list(store.entries.values()))
        elapsed_ms = round((time.perf_counter() - start) * 1000)
        return {
            "targets": targets,
            "totalImages": len(store.entries),
            "indexedCount": indexed_count,
            "skippedCount": skipped_count,
            "removedCount": removed_count,
            "elapsedMs": elapsed_ms,
        }

    @app.post("/score")
    def score_listings(req: ScoreRequest) -> dict[str, object]:
        if req.referenceDir:
            ref_dir = Path(req.referenceDir)
            resolved_ref_dir = str(ref_dir.resolve())
            if (
                (not store.entries or store.reference_dir != resolved_ref_dir)
                and ref_dir.exists()
                and ref_dir.is_dir()
            ):
                index_references(IndexRequest(referenceDir=req.referenceDir, forceRebuild=False))

        active_set = set(req.activeTargetIds) if req.activeTargetIds is not None else None
        active_refs = [
            entry
            for entry in store.entries.values()
            if active_set is None or entry.target_id in active_set
        ]

        results: dict[str, dict[str, object] | None] = {}
        embeddings_out: dict[str, dict[str, object]] = {}

        for listing in req.listings:
            if not active_refs or not listing.photos:
                results[listing.listingKey] = None
                continue

            best_match: dict[str, object] | None = None
            best_score = -1.0

            for photo in listing.photos:
                query_patches: np.ndarray | None = None
                query_lab_hist: np.ndarray | None = None

                if photo.embedding is not None:
                    query_patches = np.asarray(photo.embedding.patchFeatures, dtype=np.float32)
                    query_lab_hist = np.asarray(photo.embedding.labHist, dtype=np.float32)
                elif photo.imageBase64:
                    try:
                        raw_bytes = base64.b64decode(photo.imageBase64)
                        with Image.open(io.BytesIO(raw_bytes)) as img:
                            encoded = pipeline.encode_image(img, photo.photoUrl)
                        query_patches = encoded.patch_features
                        query_lab_hist = encoded.lab_hist
                        if req.returnEmbeddings:
                            embeddings_out[photo.photoUrl] = {
                                "patchFeatures": query_patches.tolist(),
                                "labHist": query_lab_hist.tolist(),
                            }
                    except Exception:
                        continue
                else:
                    continue

                if query_patches is None or query_lab_hist is None:
                    continue

                for ref in active_refs:
                    combined, patch_score, color_score = pipeline.score_pair(
                        query_patches,
                        query_lab_hist,
                        ref.patch_features,
                        ref.lab_hist,
                    )
                    if combined > best_score:
                        best_score = combined
                        best_match = {
                            "score": combined,
                            "patchScore": patch_score,
                            "colorScore": color_score,
                            "targetId": ref.target_id,
                            "targetName": ref.target_name,
                            "referenceImageId": ref.id,
                            "referenceImageRelativePath": ref.relative_path,
                            "matchedPhotoUrl": photo.photoUrl,
                            "matchedPhotoIndex": photo.photoIndex,
                        }

            results[listing.listingKey] = best_match

        response: dict[str, object] = {"results": results}
        if req.returnEmbeddings:
            response["embeddings"] = embeddings_out
        return response

    @app.post("/shutdown")
    async def shutdown() -> dict[str, bool]:
        server = app.state.server
        if server is not None:
            server.should_exit = True
        else:
            loop = asyncio.get_running_loop()
            if os.environ.get("UMS_ALLOW_SELF_SIGTERM") == "1":
                loop.call_later(0.05, lambda: os.kill(os.getpid(), signal.SIGTERM))
        return {"ok": True}

    return app


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(description="Unified Marketplace Search Vision Sidecar")
    parser.add_argument("--host", default="127.0.0.1", help="Bind host (must be 127.0.0.1)")
    parser.add_argument("--port", type=int, default=8123, help="Bind port")
    parser.add_argument("--data-dir", default=None, help="Persistent UMS data directory")
    parser.add_argument("--index-path", default=None, help="Explicit Reference Index file path")
    args = parser.parse_args(argv)

    if args.host != "127.0.0.1":
        raise SystemExit("Refusing to bind vision sidecar to non-loopback host; use 127.0.0.1.")

    app = create_app(data_dir=args.data_dir, index_path=args.index_path)
    config = uvicorn.Config(app, host="127.0.0.1", port=args.port, log_level="info")
    server = uvicorn.Server(config)
    app.state.server = server
    server.run()


if __name__ == "__main__":
    main()
