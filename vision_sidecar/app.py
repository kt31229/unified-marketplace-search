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
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Literal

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
from vision_sidecar.models import (
    DEFAULT_STAGE2_MATCHER_MODE,
    DEFAULT_STAGE2_MATCHER_NAME,
    MATCHER_MODE_DISPLAY_NAMES,
    PIPELINE_VERSION,
    STAGE2_MATCHER_MODE_EFFICIENTLOFTR,
    STAGE2_MATCHER_MODE_LOFTR,
    STAGE2_MATCHER_MODE_NONE,
    RealModelLoader,
    VisionModels,
)
from vision_sidecar.pipeline import (
    STAGE1_FLOOR,
    STAGE2_LOCAL_WEIGHT,
    STAGE2_TAU,
    LocalFeatures,
    SemiDenseCrop,
    VisionPipeline,
    blend_stage2_score,
    compute_reference_reliability,
    decode_semi_dense_crop_bytes,
    decode_semi_dense_payload,
    decode_stage2_payload,
    encode_semi_dense_crop_bytes,
    encode_semi_dense_payload,
    encode_stage2_payload,
    is_texture_filename,
    select_stage2_candidates,
)

MatcherMode = Literal["none", "aliked_lightglue", "loftr", "efficientloftr"]


class IndexRequest(BaseModel):
    referenceDir: str
    forceRebuild: bool = False
    includeSemiDenseCrop: bool = True


class PrecomputedEmbedding(BaseModel):
    patchFeatures: list[list[float]]
    labHist: list[float]
    stage2PayloadBase64: str | None = None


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
    stage1Floor: float | None = None
    stage2Tau: float | None = None
    stage2LocalWeight: float | None = None
    matcherMode: MatcherMode | None = None
    includeDiagnostics: bool = False
    listings: list[ScoreListingInput]


@dataclass
class _Stage1Candidate:
    score: float
    patch_score: float
    color_score: float
    ref: IndexedReferenceImage


def _build_match_payload(
    *,
    score: float,
    patch_score: float,
    color_score: float,
    local_score: float | None,
    local_match_count: int | None,
    ref: IndexedReferenceImage,
    photo: ScorePhotoInput,
    local_matcher: str | None = DEFAULT_STAGE2_MATCHER_NAME,
) -> dict[str, object]:
    return {
        "score": score,
        "patchScore": patch_score,
        "colorScore": color_score,
        "localScore": local_score,
        "localMatcher": local_matcher,
        "localMatchCount": local_match_count,
        "targetId": ref.target_id,
        "targetName": ref.target_name,
        "referenceImageId": ref.id,
        "referenceImageRelativePath": ref.relative_path,
        "matchedPhotoUrl": photo.photoUrl,
        "matchedPhotoIndex": photo.photoIndex,
    }


def _ensure_semi_dense_ref_crops(
    entries: list[IndexedReferenceImage],
    pipeline: VisionPipeline,
    store: ReferenceIndexStore,
) -> None:
    """Lazily populate and persist S2C1 semi-dense reference crops when missing."""
    if not store.reference_dir:
        return
    ref_root = Path(store.reference_dir)
    updated = False
    for entry in entries:
        if entry.semi_dense_crop is not None or entry.local_reliability <= 0.0:
            continue
        abs_path = ref_root / entry.relative_path
        if not abs_path.exists():
            continue
        with Image.open(abs_path) as img:
            rgb = img.convert("RGB")
            raw_mask = (
                None if entry.is_swatch else pipeline.model_loader.predict_foreground_mask(rgb)
            )
            sd_crop = pipeline.extract_semi_dense_crop(rgb, raw_mask, entry.is_swatch)
            entry.semi_dense_crop = encode_semi_dense_crop_bytes(sd_crop)
            updated = True
    if updated:
        store.save()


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
                "textureCount": 0,
                "images": [],
            }
            grouped[entry.target_id] = bucket
        is_texture = is_texture_filename(entry.relative_path)
        bucket["imageCount"] += 1
        if entry.is_swatch:
            bucket["swatchCount"] += 1
        if is_texture:
            bucket["textureCount"] += 1
        bucket["images"].append(
            {
                "id": entry.id,
                "relativePath": entry.relative_path,
                "isSwatch": entry.is_swatch,
                "isTexture": is_texture,
                "masked": entry.masked,
                "sha256": entry.sha256,
                "localReliability": round(entry.local_reliability, 4),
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
                and (not req.includeSemiDenseCrop or existing.semi_dense_crop is not None)
            ):
                skipped_count += 1
                continue

            with Image.open(abs_path) as img:
                encoded = pipeline.encode_image(img, rel_posix)
                local_feats = pipeline.extract_stage2_features(
                    img, encoded.raw_mask, encoded.is_swatch
                )
                semi_dense_crop_bytes = (
                    encode_semi_dense_crop_bytes(
                        pipeline.extract_semi_dense_crop(img, encoded.raw_mask, encoded.is_swatch)
                    )
                    if req.includeSemiDenseCrop
                    else None
                )
            reliability = compute_reference_reliability(
                local_feats.keypoints, local_feats.descriptors, rel_posix
            )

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
                local_reliability=reliability,
                local_keypoints=local_feats.keypoints,
                local_descriptors=local_feats.descriptors,
                local_image_size=local_feats.image_size,
                semi_dense_crop=semi_dense_crop_bytes,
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

        stage1_floor = STAGE1_FLOOR if req.stage1Floor is None else float(req.stage1Floor)
        stage2_tau = STAGE2_TAU if req.stage2Tau is None else float(req.stage2Tau)
        stage2_w_local = (
            STAGE2_LOCAL_WEIGHT if req.stage2LocalWeight is None else float(req.stage2LocalWeight)
        )
        matcher_mode = req.matcherMode or DEFAULT_STAGE2_MATCHER_MODE
        matcher_display_name = MATCHER_MODE_DISPLAY_NAMES[matcher_mode]
        is_semi_dense = matcher_mode in (
            STAGE2_MATCHER_MODE_LOFTR,
            STAGE2_MATCHER_MODE_EFFICIENTLOFTR,
        )

        score_start = time.perf_counter()
        if req.includeDiagnostics:
            loader.reset_peak_vram()
        per_listing_latency_ms: dict[str, float] = {}

        for listing in req.listings:
            listing_start = time.perf_counter()
            if not active_refs or not listing.photos:
                results[listing.listingKey] = None
                per_listing_latency_ms[listing.listingKey] = round(
                    (time.perf_counter() - listing_start) * 1000.0, 2
                )
                continue

            best_match: dict[str, object] | None = None
            best_score = -1.0

            for photo in listing.photos:
                query_patches: np.ndarray | None = None
                query_lab_hist: np.ndarray | None = None
                query_local: LocalFeatures | None = None
                query_sd_crop: SemiDenseCrop | None = None
                raw_rgb: Image.Image | None = None
                raw_mask: np.ndarray | None = None
                raw_is_swatch = False

                if photo.embedding is not None:
                    query_patches = np.asarray(photo.embedding.patchFeatures, dtype=np.float32)
                    query_lab_hist = np.asarray(photo.embedding.labHist, dtype=np.float32)
                    if photo.embedding.stage2PayloadBase64:
                        if is_semi_dense:
                            query_sd_crop = decode_semi_dense_payload(
                                photo.embedding.stage2PayloadBase64
                            )
                        else:
                            query_local = decode_stage2_payload(photo.embedding.stage2PayloadBase64)
                elif photo.imageBase64:
                    try:
                        raw_bytes = base64.b64decode(photo.imageBase64)
                        with Image.open(io.BytesIO(raw_bytes)) as img:
                            raw_rgb = img.convert("RGB")
                            encoded = pipeline.encode_image(raw_rgb, photo.photoUrl)
                        query_patches = encoded.patch_features
                        query_lab_hist = encoded.lab_hist
                        raw_mask = encoded.raw_mask
                        raw_is_swatch = encoded.is_swatch
                    except Exception:
                        continue
                else:
                    continue

                if query_patches is None or query_lab_hist is None:
                    continue

                stage1_ranked: list[_Stage1Candidate] = []
                for ref in active_refs:
                    combined, patch_score, color_score = pipeline.score_pair(
                        query_patches,
                        query_lab_hist,
                        ref.patch_features,
                        ref.lab_hist,
                    )
                    stage1_ranked.append(
                        _Stage1Candidate(
                            score=combined,
                            patch_score=patch_score,
                            color_score=color_score,
                            ref=ref,
                        )
                    )
                stage1_ranked.sort(key=lambda item: item.score, reverse=True)

                top_s1 = stage1_ranked[0]
                if matcher_mode == STAGE2_MATCHER_MODE_NONE or top_s1.score < stage1_floor:
                    if req.returnEmbeddings and photo.embedding is None:
                        embeddings_out[photo.photoUrl] = {
                            "patchFeatures": query_patches.tolist(),
                            "labHist": query_lab_hist.tolist(),
                            "stage2PayloadBase64": None,
                        }
                    if top_s1.score > best_score:
                        best_score = top_s1.score
                        best_match = _build_match_payload(
                            score=top_s1.score,
                            patch_score=top_s1.patch_score,
                            color_score=top_s1.color_score,
                            local_score=None,
                            local_match_count=None,
                            ref=top_s1.ref,
                            photo=photo,
                            local_matcher=matcher_display_name,
                        )
                    continue

                candidates = select_stage2_candidates(
                    stage1_ranked, lambda item: item.ref.target_id
                )
                needs_local = any(c.ref.local_reliability > 0.0 for c in candidates)

                if is_semi_dense:
                    if (
                        query_sd_crop is None
                        and raw_rgb is not None
                        and (needs_local or req.returnEmbeddings)
                    ):
                        query_sd_crop = pipeline.extract_semi_dense_crop(
                            raw_rgb, raw_mask, raw_is_swatch
                        )
                    if req.returnEmbeddings and photo.embedding is None:
                        embeddings_out[photo.photoUrl] = {
                            "patchFeatures": query_patches.tolist(),
                            "labHist": query_lab_hist.tolist(),
                            "stage2PayloadBase64": (
                                encode_semi_dense_payload(query_sd_crop)
                                if query_sd_crop is not None
                                else None
                            ),
                        }
                    if needs_local:
                        _ensure_semi_dense_ref_crops([c.ref for c in candidates], pipeline, store)
                else:
                    if (
                        query_local is None
                        and raw_rgb is not None
                        and (needs_local or req.returnEmbeddings)
                    ):
                        query_local = pipeline.extract_stage2_features(
                            raw_rgb, raw_mask, raw_is_swatch
                        )

                    if req.returnEmbeddings and photo.embedding is None:
                        embeddings_out[photo.photoUrl] = {
                            "patchFeatures": query_patches.tolist(),
                            "labHist": query_lab_hist.tolist(),
                            "stage2PayloadBase64": (
                                encode_stage2_payload(query_local)
                                if query_local is not None
                                else None
                            ),
                        }

                for cand in candidates:
                    ref = cand.ref
                    local_score: float | None = None
                    local_match_count: int | None = None
                    final_score = cand.score

                    if ref.local_reliability > 0.0:
                        if is_semi_dense:
                            ref_crop = (
                                decode_semi_dense_crop_bytes(ref.semi_dense_crop)
                                if ref.semi_dense_crop is not None
                                else None
                            )
                            if query_sd_crop is not None and ref_crop is not None:
                                raw_local, raw_count = pipeline.score_semi_dense_pair(
                                    matcher_mode,
                                    query_sd_crop,
                                    ref_crop,
                                    tau=stage2_tau,
                                )
                                final_score = blend_stage2_score(
                                    cand.score,
                                    raw_local,
                                    ref.local_reliability,
                                    w_local=stage2_w_local,
                                )
                                local_score = raw_local
                                local_match_count = raw_count
                        elif (
                            query_local is not None
                            and ref.local_keypoints is not None
                            and ref.local_descriptors is not None
                        ):
                            ref_local = LocalFeatures(
                                keypoints=ref.local_keypoints,
                                descriptors=ref.local_descriptors,
                                image_size=ref.local_image_size,
                            )
                            raw_local, raw_count = pipeline.score_stage2_pair(
                                query_local, ref_local, tau=stage2_tau
                            )
                            final_score = blend_stage2_score(
                                cand.score,
                                raw_local,
                                ref.local_reliability,
                                w_local=stage2_w_local,
                            )
                            local_score = raw_local
                            local_match_count = raw_count

                    if final_score > best_score:
                        best_score = final_score
                        best_match = _build_match_payload(
                            score=final_score,
                            patch_score=cand.patch_score,
                            color_score=cand.color_score,
                            local_score=local_score,
                            local_match_count=local_match_count,
                            ref=ref,
                            photo=photo,
                            local_matcher=matcher_display_name,
                        )

            results[listing.listingKey] = best_match
            per_listing_latency_ms[listing.listingKey] = round(
                (time.perf_counter() - listing_start) * 1000.0, 2
            )

        response: dict[str, object] = {"results": results}
        if req.returnEmbeddings:
            response["embeddings"] = embeddings_out
        if req.includeDiagnostics:
            response["diagnostics"] = {
                "matcherMode": matcher_mode,
                "matcherName": matcher_display_name,
                "elapsedMs": round((time.perf_counter() - score_start) * 1000.0, 2),
                "peakVramMb": loader.get_peak_vram_mb(),
                "perListingLatencyMs": per_listing_latency_ms,
            }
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
