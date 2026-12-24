"""Pure trigger matching and bounded action-image preparation."""

from __future__ import annotations

import base64
import binascii
import math
import sys
from dataclasses import dataclass
from typing import Any

import cv2
import numpy as np

from analyze_trigger import ANALYZER_VERSION, structural_maps
from monitor_protocol import MonitorProtocolError, validate_ratio
from game_geometry import GameGeometry
from layout_learning import LayoutLearning
from geometry.aspect import aspect_gap
from geometry.game_rect import pixel_rect
from geometry.vs_orient_trigger import ORIENT_T, OrientationTrigger
from geometry.rank_line import RankTemplates, check_rank, medal_in_zone
from geometry.zones import Badge, layout_kind
from prediction_values import RANK_UNKNOWN
from result_reader import ResultReader
from trigger_matching import create_orb, create_orb_matcher, score_orb_alignment

NORMALIZED_SIZE = 128
# `triggered` rank fields when the check does not run (spectate, full-frame).
NO_RANK = {"rank": RANK_UNKNOWN, "rankEvidence": None}
# Second zone (owner, 26.10.2026): only medals on the VS screen name the opponent surely, the
# battle screen shows nickname and clan at the top-left about 2.5 s after the VS fire.
# It is taken on the first frame after that without the VS; none after the deadline.
BATTLE_CAPTURE_DELAY = 2.5
BATTLE_CAPTURE_DEADLINE = 6.0
# The saved zone is taken this much taller: on tall phones the panel sits lower, under a black
# strip, and the clan line was cut off in 291 of one user's 310 scans (24.12.2026).
BATTLE_ZONE_GROWTH = 1.9
# stderr code when a C3 asset cannot be loaded (opponent search goes on).
C3_ASSET_FAILED = "PREDICTION_ASSET_UNAVAILABLE"


def _load_c3(loader):
    """A missing or corrupt C3 asset turns that prediction part off; it never
    stops the opponent monitor (review m-15)."""
    try:
        return loader()
    except Exception as error:
        sys.stderr.write(f"{C3_ASSET_FAILED} {type(error).__name__}\n")
        return None


class InvalidFrameError(RuntimeError):
    pass


class GeometryChangedError(RuntimeError):
    pass


def ratio_rect(ratio: dict[str, float], frame_width: int, frame_height: int, parent=None):
    if parent is None:
        base_x, base_y, base_width, base_height = 0, 0, frame_width, frame_height
    else:
        base_x, base_y, base_width, base_height = parent
    x = base_x + int(round(ratio["x"] * base_width))
    y = base_y + int(round(ratio["y"] * base_height))
    right = base_x + int(round((ratio["x"] + ratio["width"]) * base_width))
    bottom = base_y + int(round((ratio["y"] + ratio["height"]) * base_height))
    x = min(max(base_x, x), base_x + base_width - 1)
    y = min(max(base_y, y), base_y + base_height - 1)
    right = min(max(x + 1, right), base_x + base_width)
    bottom = min(max(y + 1, bottom), base_y + base_height)
    width = right - x
    height = bottom - y
    if x < 0 or y < 0 or right > frame_width or bottom > frame_height:
        raise GeometryChangedError("configured region exceeds the current source frame")
    return x, y, width, height


def crop(image: np.ndarray, rect):
    x, y, width, height = rect
    return image[y : y + height, x : x + width]


def ensure_bgr(image: np.ndarray) -> np.ndarray:
    if not isinstance(image, np.ndarray) or image.ndim != 3 or image.shape[2] not in (3, 4) or image.dtype != np.uint8:
        raise InvalidFrameError("capture frame format is invalid")
    return image[:, :, :3]


class TriggerProfile:
    def __init__(self, value: Any):
        required = {
            "schemaVersion",
            "analyzer",
            "innerRect",
            "structureAlgorithm",
            "structureHash64",
            "matcherMode",
            "normalizedTemplateSize",
            "structureTemplateBase64",
            "edgeTemplateBase64",
            "orientationTemplateBase64",
            "quality",
        }
        if not isinstance(value, dict) or set(value) != required:
            raise MonitorProtocolError("trigger profile fields are invalid")
        analyzer = value["analyzer"]
        if (
            not isinstance(analyzer, dict)
            or set(analyzer) != {"name", "version"}
            or analyzer["name"] != "cr-tools-trigger-analyzer"
            or not isinstance(analyzer["version"], str)
        ):
            raise MonitorProtocolError("trigger analyzer is invalid")
        if analyzer["version"] != ANALYZER_VERSION:
            raise MonitorProtocolError("trigger profile must be re-analyzed")
        if value["schemaVersion"] != 3 or value["structureAlgorithm"] != "max-channel-scharr-v1":
            raise MonitorProtocolError("trigger profile version is invalid")
        structure_hash = value["structureHash64"]
        if not isinstance(structure_hash, str) or len(structure_hash) != 16:
            raise MonitorProtocolError("trigger structure hash is invalid")
        try:
            int(structure_hash, 16)
        except ValueError as error:
            raise MonitorProtocolError("trigger structure hash is invalid") from error
        self.inner_ratio = validate_ratio(value["innerRect"], "trigger inner rect")
        self.matcher_mode = value["matcherMode"]
        if self.matcher_mode not in ("edge", "edge_orb"):
            raise MonitorProtocolError("trigger matcher mode is invalid")
        size = value["normalizedTemplateSize"]
        if size != {"width": NORMALIZED_SIZE, "height": NORMALIZED_SIZE}:
            raise MonitorProtocolError("trigger normalized size must be 128x128")
        self.template_structure = _decode_template(
            value["structureTemplateBase64"], "structure"
        )
        self.template_edges = _decode_template(value["edgeTemplateBase64"], "edge")
        self.template_orientation = _decode_template(
            value["orientationTemplateBase64"], "orientation"
        )
        self.template_edges = np.where(self.template_edges > 0, 255, 0).astype(np.uint8)
        quality = value["quality"]
        if not isinstance(quality, dict) or set(quality) != {
            "grade",
            "score",
            "edgePixelCount",
            "edgeCoverage",
            "keypointsCount",
            "cropConfidence",
            "cropAreaRatio",
        }:
            raise MonitorProtocolError("trigger quality fields are invalid")
        self.quality_grade = quality["grade"]
        if self.quality_grade not in ("high", "medium"):
            raise MonitorProtocolError("trigger quality grade is invalid")
        _bounded_float(quality["score"], 0, 1, "trigger quality score")
        _bounded_int(quality["edgePixelCount"], 1, NORMALIZED_SIZE**2, "edge count")
        _bounded_float(quality["edgeCoverage"], 0, 1, "edge coverage")
        _bounded_int(quality["keypointsCount"], 0, 10000, "keypoints count")
        _bounded_float(quality["cropConfidence"], 0, 1, "crop confidence")
        _bounded_float(quality["cropAreaRatio"], 0.000001, 1, "crop area ratio")
        self.template_weights = np.maximum(
            self.template_structure.astype(np.float32) / 255.0, 0.2
        )
        self.template_edge_mask = self.template_edges > 0
        if int(np.count_nonzero(self.template_edge_mask)) < 80:
            raise MonitorProtocolError("trigger template has insufficient structure")
        self.template_orientation_descriptor = _orientation_descriptor(
            self.template_edges,
            self.template_orientation,
            self.template_structure,
        )
        self.template_edge_neighborhood = cv2.dilate(
            self.template_edges, np.ones((5, 5), np.uint8)
        )
        self.template_correlation_mask = cv2.dilate(
            self.template_edges, np.ones((7, 7), np.uint8)
        ) > 0
        self.orb = create_orb()
        self.matcher = create_orb_matcher()
        self.template_keypoints, self.template_descriptors = self.orb.detectAndCompute(
            self.template_structure, None
        )

    def evaluate(self, image: np.ndarray) -> "MatchResult":
        structure, edges, orientation = structural_maps(
            image, (NORMALIZED_SIZE, NORMALIZED_SIZE)
        )
        best: MatchResult | None = None
        best_maps: tuple[np.ndarray, np.ndarray, np.ndarray] | None = None
        transforms = [(1.0, x, y) for x in (-3, 0, 3) for y in (-3, 0, 3)]
        transforms.extend(((0.97, 0, 0), (1.03, 0, 0)))
        for scale, offset_x, offset_y in transforms:
            candidate = _transform_maps(
                structure, edges, orientation, scale, offset_x, offset_y
            )
            result = self._score_structure(*candidate)
            if best is None or result.score > best.score:
                best = result
                best_maps = candidate
        if best is None or best_maps is None:
            return MatchResult(False, 0.0, 0.0, 0.0, 0.0, 0, "no_candidate")

        orb_inliers = 0
        orb_score = 0.0
        orb_viable = False
        if self.matcher_mode == "edge_orb":
            alignment = score_orb_alignment(
                self.template_keypoints,
                self.template_descriptors,
                best_maps[0],
                orb=self.orb,
                matcher=self.matcher,
            )
            orb_inliers = alignment.inliers
            orb_score = alignment.score
            orb_viable = alignment.viable
        support_floor = 0.62 if self.quality_grade == "high" else 0.66
        score_floor = 0.69 if self.quality_grade == "high" else 0.73
        if self.matcher_mode == "edge_orb" and orb_viable:
            final_score = min(1.0, best.score * 0.85 + orb_score * 0.15)
            matched = best.support >= support_floor and final_score >= score_floor
        elif self.matcher_mode == "edge_orb":
            final_score = best.score
            matched = False
        else:
            final_score = best.score
            matched = best.support >= support_floor and final_score >= score_floor
        return MatchResult(
            matched,
            final_score,
            best.support,
            best.orientation,
            best.correlation,
            orb_inliers,
            "pass" if matched else "structure_below_threshold",
        )

    def matches(self, image: np.ndarray) -> bool:
        return self.evaluate(image).matched

    def _score_structure(
        self, structure: np.ndarray, edges: np.ndarray, orientation: np.ndarray
    ) -> "MatchResult":
        candidate_edges = edges > 0
        if not np.any(candidate_edges):
            # OpenCV uses a float32 sentinel when there are no target edges.
            # Squaring that distance overflows; an empty frame cannot match.
            return MatchResult(False, 0.0, 0.0, 0.0, 0.0, 0, "no_candidate_edges")
        distance = cv2.distanceTransform(
            np.where(candidate_edges, 0, 1).astype(np.uint8), cv2.DIST_L2, 3
        )
        support_values = np.exp(-np.square(distance[self.template_edge_mask] / 2.2))
        weights = self.template_weights[self.template_edge_mask]
        support = float(np.average(support_values, weights=weights))
        relevant_candidate = np.where(
            self.template_edge_neighborhood > 0, edges, 0
        ).astype(np.uint8)
        candidate_descriptor = _orientation_descriptor(
            relevant_candidate, orientation, structure
        )
        orientation_score = float(
            np.clip(
                np.dot(self.template_orientation_descriptor, candidate_descriptor), 0, 1
            )
        )
        correlation = _masked_correlation(
            self.template_structure.astype(np.float32),
            structure.astype(np.float32),
            self.template_correlation_mask,
        )
        score = 0.58 * support + 0.27 * orientation_score + 0.15 * max(0.0, correlation)
        return MatchResult(
            False, score, support, orientation_score, correlation, 0, "scored"
        )


@dataclass(frozen=True)
class MatchResult:
    matched: bool
    score: float
    support: float | None
    orientation: float | None
    correlation: float | None
    orb_inliers: int | None
    reason: str
    matcher: str = "structural"


def _decode_template(encoded: Any, name: str) -> np.ndarray:
    if not isinstance(encoded, str) or not 1 <= len(encoded) <= 32 * 1024:
        raise MonitorProtocolError(f"trigger {name} template is invalid")
    try:
        raw = base64.b64decode(encoded, validate=True)
    except (ValueError, binascii.Error) as error:
        raise MonitorProtocolError(f"trigger {name} template encoding is invalid") from error
    template = cv2.imdecode(np.frombuffer(raw, dtype=np.uint8), cv2.IMREAD_GRAYSCALE)
    if template is None or template.shape != (NORMALIZED_SIZE, NORMALIZED_SIZE):
        raise MonitorProtocolError(f"trigger {name} template image is invalid")
    return template


def _transform_maps(
    structure: np.ndarray,
    edges: np.ndarray,
    orientation: np.ndarray,
    scale: float,
    offset_x: int,
    offset_y: int,
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    center = (NORMALIZED_SIZE - 1) / 2.0
    matrix = np.array(
        [
            [scale, 0.0, offset_x + center * (1.0 - scale)],
            [0.0, scale, offset_y + center * (1.0 - scale)],
        ],
        dtype=np.float32,
    )
    linear = cv2.warpAffine(
        structure, matrix, (NORMALIZED_SIZE, NORMALIZED_SIZE), flags=cv2.INTER_LINEAR
    )
    edge = cv2.warpAffine(
        edges, matrix, (NORMALIZED_SIZE, NORMALIZED_SIZE), flags=cv2.INTER_NEAREST
    )
    angle = cv2.warpAffine(
        orientation, matrix, (NORMALIZED_SIZE, NORMALIZED_SIZE), flags=cv2.INTER_NEAREST
    )
    return linear, edge, angle


def _orientation_descriptor(
    edges: np.ndarray, orientation: np.ndarray, weights: np.ndarray
) -> np.ndarray:
    descriptor = np.zeros((4, 4, 9), dtype=np.float32)
    for row in range(4):
        for column in range(4):
            row_slice = slice(row * 32, (row + 1) * 32)
            column_slice = slice(column * 32, (column + 1) * 32)
            mask = edges[row_slice, column_slice] > 0
            if not np.any(mask):
                continue
            angles = orientation[row_slice, column_slice][mask].astype(np.float32)
            values = weights[row_slice, column_slice][mask].astype(np.float32) / 255.0
            bins = np.minimum(8, (angles / 20.0).astype(np.int32))
            descriptor[row, column] = np.bincount(bins, weights=values, minlength=9)
    flattened = descriptor.reshape(-1)
    norm = float(np.linalg.norm(flattened))
    return flattened / norm if norm > 0 else flattened


def _masked_correlation(left: np.ndarray, right: np.ndarray, mask: np.ndarray) -> float:
    left_values = left[mask]
    right_values = right[mask]
    left_values = left_values - float(left_values.mean())
    right_values = right_values - float(right_values.mean())
    denominator = float(np.linalg.norm(left_values) * np.linalg.norm(right_values))
    if denominator <= 1e-6:
        return 0.0
    return float(np.clip(np.dot(left_values, right_values) / denominator, -1, 1))


class TemporalGate:
    def __init__(self, confirmations_needed: int, cooldown_seconds: float):
        self.confirmations_needed = confirmations_needed
        self.cooldown_seconds = cooldown_seconds
        self.confirmations = 0
        self.release_frames = 0
        self.armed = True
        self.last_trigger_time = -math.inf
        # Why the last matched frame did not fire: "rearm" (no release since
        # the previous fire), "cooldown" or "confirm" (more frames needed).
        self.blocked: str | None = None

    def observe(self, matched: bool, now: float) -> bool:
        self.blocked = None
        if not matched:
            self.confirmations = 0
            if not self.armed:
                self.release_frames += 1
                if self.release_frames >= 2:
                    self.armed = True
            return False
        self.release_frames = 0
        if not self.armed or now - self.last_trigger_time < self.cooldown_seconds:
            self.blocked = "rearm" if not self.armed else "cooldown"
            self.confirmations = 0
            return False
        self.confirmations += 1
        if self.confirmations < self.confirmations_needed:
            self.blocked = "confirm"
            return False
        self.confirmations = 0
        self.armed = False
        self.last_trigger_time = now
        return True


# A non-VS frame scores at most ~0.2 in the owner replays; 0.3 marks a candidate.
CANDIDATE_T = 0.30
# Diagnostics score a mismatched game with the closest layout only this close.
SHADOW_ASPECT_TOL = 0.15
# A VS candidate that ends this way without firing disproves an inferred
# chrome band: the zones it placed missed the badge (owner F11, 17.10.2026).
BAND_MISS_REASONS = frozenset({"confirm", "score", "learning", "aspect"})


class VsCandidateLog:
    """One compact record per VS candidate or near miss (intermittent-miss
    diagnostics): the best score, the geometry it was evaluated on and why it
    did not fire. Bounded to one record per episode, one per second and
    twenty per minute; dropped records are counted in the next one."""

    END_FRAMES = 3
    MAX_SECONDS = 4.0
    MIN_INTERVAL = 1.0
    PER_MINUTE = 20

    def __init__(self):
        self.episode: dict[str, Any] | None = None
        self.quiet = 0
        self.emitted: list[float] = []
        self.suppressed = 0
        # Reason of the episode that ended on the last observed frame, emitted or not.
        self.ended: str | None = None

    def observe(self, now: float, sample: dict[str, Any] | None) -> dict[str, Any] | None:
        """`sample` is None for a frame without candidate evidence."""
        self.ended = None
        if sample is not None:
            if self.episode is None:
                # Seconds since the previous fire when this candidate began (cooldown evidence).
                self.episode = {"start": now, "frames": 0, "matched": 0, "best": None, "blocked": set(),
                                "fired": False, "kindIgnored": False, "code": None, "sinceFireS": sample["sinceFireS"]}
            episode = self.episode
            self.quiet = 0
            episode["frames"] += 1
            episode["matched"] += bool(sample["matched"])
            episode["fired"] |= sample["fired"]
            episode["kindIgnored"] |= sample["kindIgnored"]
            episode["code"] = sample["code"] or episode["code"]
            if sample["blocked"]:
                episode["blocked"].add(sample["blocked"])
            best = episode["best"]
            if best is None or (sample["score"] is not None and (best["score"] is None or sample["score"] > best["score"])):
                episode["best"] = sample
            if now - episode["start"] < self.MAX_SECONDS:
                return None
        elif self.episode is None:
            return None
        else:
            self.quiet += 1
            if self.quiet < self.END_FRAMES:
                return None
        episode, self.episode, self.quiet = self.episode, None, 0
        self.ended = self._reason(episode)
        self.emitted = [moment for moment in self.emitted if now - moment < 60]
        if (self.emitted and now - self.emitted[-1] < self.MIN_INTERVAL) or len(self.emitted) >= self.PER_MINUTE:
            self.suppressed += 1
            return None
        self.emitted.append(now)
        best, suppressed, self.suppressed = episode["best"], self.suppressed, 0
        return {"reason": self.ended, "state": best["state"],
                "score": None if best["score"] is None else round(best["score"], 4),
                "frames": episode["frames"], "matchedFrames": episode["matched"],
                "sinceFireS": episode["sinceFireS"], "frameWidth": best["frameWidth"], "frameHeight": best["frameHeight"],
                "gameRect": best["gameRect"], "gameAspect": best["gameAspect"], "layoutAspect": best["layoutAspect"],
                "kind": best["kind"], "learnedLayout": best["learnedLayout"], "code": episode["code"],
                "suppressed": suppressed}

    @staticmethod
    def _reason(episode: dict[str, Any]) -> str:
        if episode["fired"]:
            return "fired"
        for blocked in ("cooldown", "rearm", "confirm"):
            if blocked in episode["blocked"]:
                return blocked
        if episode["kindIgnored"]:
            return "kind"
        best = episode["best"]
        # Learning, when enabled, owns an unknown aspect; otherwise it stays blocked.
        if best["state"] == "aspect_unknown" and best["learningEnabled"]:
            return "learning"
        if best["state"] in ("aspect_mismatch", "aspect_unknown"):
            return "aspect"
        return "score"


def _bounded_int(value: Any, minimum: int, maximum: int, name: str) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or not minimum <= value <= maximum:
        raise MonitorProtocolError(f"{name} is invalid")
    return value


def _bounded_float(value: Any, minimum: float, maximum: float, name: str) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
        raise MonitorProtocolError(f"{name} is invalid")
    result = float(value)
    if not minimum <= result <= maximum:
        raise MonitorProtocolError(f"{name} is invalid")
    return result


def encode_action_png(image: np.ndarray, limits: dict[str, Any]) -> tuple[bytes, int, int]:
    bgr = ensure_bgr(image)
    height, width = bgr.shape[:2]
    scale = min(
        1.0,
        limits["maxImageWidth"] / width,
        limits["maxImageHeight"] / height,
        math.sqrt(limits["maxImagePixels"] / (width * height)),
    )
    if scale < 1.0:
        width = max(1, int(width * scale))
        height = max(1, int(height * scale))
        bgr = cv2.resize(bgr, (width, height), interpolation=cv2.INTER_AREA)
    source = bgr
    max_bytes = limits["maxImageBytes"]
    upper_scale = 1.0
    lower_scale = 0.0
    best: tuple[bytes, int, int] | None = None
    candidate_scale = 1.0
    for _ in range(8):
        candidate_width = max(1, int(width * candidate_scale))
        candidate_height = max(1, int(height * candidate_scale))
        candidate = (
            source
            if candidate_width == width and candidate_height == height
            else cv2.resize(
                source,
                (candidate_width, candidate_height),
                interpolation=cv2.INTER_AREA,
            )
        )
        # Level 1: this runs before `triggered` is sent; level 9 cost 77–304 ms for ~20%
        # smaller files, far below the byte cap that the scale search still enforces.
        ok, encoded = cv2.imencode(
            ".png", candidate, [cv2.IMWRITE_PNG_COMPRESSION, 1]
        )
        if not ok:
            raise RuntimeError("action image could not be encoded")
        output = encoded.tobytes()
        if not output:
            raise RuntimeError("action image could not be encoded")
        if len(output) <= max_bytes:
            best = (output, candidate_width, candidate_height)
            lower_scale = candidate_scale
            if len(output) >= int(max_bytes * 0.98) or upper_scale - lower_scale < 0.005:
                break
            candidate_scale = (lower_scale + upper_scale) / 2.0
        else:
            upper_scale = candidate_scale
            if lower_scale > 0:
                candidate_scale = (lower_scale + upper_scale) / 2.0
            else:
                candidate_scale *= min(
                    0.95, math.sqrt(max_bytes / len(output)) * 0.98
                )
    if best is None:
        raise RuntimeError("action image exceeds the byte limit")
    return best


class TriggerEngine:
    def __init__(self, payload: dict[str, Any]):
        self.primary = payload["primary"]
        self.kind = self.primary["kind"]
        self.events = []
        self.geometry = None
        self.learner = None
        self.matchers = {}
        # The medal check of every VS capture; predictions (C3), game-relative only: own-battle
        # VS rank lines and the result screen. None when an asset failed.
        self.rank_templates: RankTemplates | None = None
        self.result_reader: ResultReader | None = None
        if self.kind == "full_frame":
            self.profile = TriggerProfile(self.primary["triggerProfile"])
            self.trigger_ratio = self.primary["regions"]["trigger"]
            self.data_ratio = self.primary["regions"]["nicknameRegion"]
            self.rank_templates = _load_c3(RankTemplates.load)
        else:
            layouts = list(self.primary["layouts"])
            self.geometry = GameGeometry(layouts)
            self.learner = LayoutLearning(layouts, self.primary["learning"]["enabled"])
            for layout in layouts:
                self._matcher(layout)
            self.rank_templates = _load_c3(RankTemplates.load)
            self.result_reader = _load_c3(ResultReader)
        self.limits = payload["limits"]
        self.frame_interval = 1.0 / self.limits["fps"]
        self.last_frame_time = -math.inf
        self.gate = TemporalGate(
            self.limits["confirmationsNeeded"], self.limits["cooldownSeconds"]
        )
        self.triggered = False
        self.triggered_kind: str | None = None
        self.triggered_rank: dict[str, Any] = NO_RANK
        # Medals on the last VS capture: its search needs no clan. False when in doubt.
        self.medals = False
        self.prediction_report: dict[str, Any] | None = None
        self.last_match: MatchResult | None = None
        self.battle_capture_at: float | None = None
        self.battle_capture: tuple[bytes, int, int] | None = None
        self.candidates = VsCandidateLog()
        self._sample: dict[str, Any] | None = None
        self.configured_aspect = (
            self.primary["configuredFrameSize"]["width"] / self.primary["configuredFrameSize"]["height"]
            if self.kind == "full_frame" else None
        )

    def process(self, frame: np.ndarray, now: float) -> tuple[bytes, int, int] | None:
        self.triggered = False
        self.triggered_kind = None
        self.triggered_rank = NO_RANK
        self.prediction_report = None
        # Game-relative ticks also feed the 5-Hz evidence/finder clock. Accept
        # exact 10-Hz timestamps despite binary-float subtraction roundoff;
        # leave the legacy full-frame scheduling contract unchanged.
        interval = self.frame_interval - (1e-9 if self.kind == "game_relative" else 0)
        if now - self.last_frame_time < interval:
            return None
        self.last_frame_time = now
        bgr = ensure_bgr(frame)
        frame_height, frame_width = bgr.shape[:2]
        if frame_width <= 0 or frame_height <= 0 or frame_width * frame_height > 20_000_000:
            raise InvalidFrameError("capture frame dimensions are invalid")
        if self.kind == "game_relative":
            return self._process_game(bgr, now)
        actual_aspect = frame_width / frame_height
        if abs(actual_aspect / self.configured_aspect - 1.0) > 0.02:
            raise GeometryChangedError("capture source aspect ratio changed")
        outer = ratio_rect(self.trigger_ratio, frame_width, frame_height)
        inner = ratio_rect(self.profile.inner_ratio, frame_width, frame_height, outer)
        self.last_match = self.profile.evaluate(crop(bgr, inner))
        if not self.gate.observe(self.last_match.matched, now):
            self._take_battle_zone(bgr, now, self.primary["regions"]["topLeftEvidenceRegion"], None)
            return None
        self.triggered = True
        self.battle_capture_at = now
        data_rect = ratio_rect(self.data_ratio, frame_width, frame_height)
        return self._vs_capture(crop(bgr, data_rect))

    def _vs_capture(self, zone) -> tuple[bytes, int, int]:
        self.medals = False
        if self.rank_templates is not None:
            try:
                self.medals = medal_in_zone(zone, self.rank_templates)
            except Exception:  # the search then waits for the battle screen
                pass
        return encode_action_png(zone, self.limits)

    def _matcher(self, layout):
        layout_id = layout["layoutId"]
        if layout_id not in self.matchers:
            trigger = layout["trigger"]
            self.matchers[layout_id] = (OrientationTrigger.from_dict(trigger) if trigger["kind"] == "vs_edge_orientation"
                                        else TriggerProfile(trigger["profile"]))
        return self.matchers[layout_id]

    def _process_game(self, bgr, now):
        self._sample = None
        action = self._process_game_frame(bgr, now)
        record = self.candidates.observe(now, self._sample)
        if record is not None:
            self.events.append(("vs_candidate", record))
        if self.candidates.ended in BAND_MISS_REASONS and self.geometry.inferred_band:
            # Whatever let the band survive re-validation, it costs one VS, not a session.
            self.geometry.drop_band()
        if not self.triggered:
            # The result screen is read only on ticks without a VS fire; an own
            # VS fire re-arms the reader (a pending battle is then missed).
            self._read_result(bgr, now)
        return action

    def _own_battle(self, bgr, rect, layout, now) -> None:
        """A VS fire: record its kind; own battles get the rank check and arm
        the result reader. Any other fire disarms it: the next result screen
        is that battle's, never the pending own one (review m-13)."""
        self.triggered = True
        self.triggered_kind = layout_kind(Badge(**layout["badge"])) if layout["badge"] else None
        reader = self.result_reader
        if self.triggered_kind != "battle":
            if reader is not None:
                reader.disarm()
            return
        if self.rank_templates is not None:
            try:
                self.triggered_rank = check_rank(bgr, rect, Badge(**layout["badge"]), self.rank_templates)
            except Exception:  # predictions must never stop opponent monitoring
                self.triggered_rank = NO_RANK
        if reader is not None:
            reader.arm(now, rank=self.triggered_rank["rank"])

    def _read_result(self, bgr, now) -> None:
        if self.result_reader is None or not self.result_reader.armed:
            return
        try:
            self.prediction_report = self.result_reader.process(bgr, self.geometry.rect, now)
        except Exception:  # predictions must never stop opponent monitoring
            self.result_reader.disarm()
            self.prediction_report = None

    def take_prediction_result(self) -> tuple[dict[str, Any], str] | None:
        """`(report, endReason)` once per read result screen."""
        report, self.prediction_report = self.prediction_report, None
        if report is None:
            return None
        return report, self.result_reader.diagnostics["endReason"]

    def finish_prediction(self, now: float) -> tuple[dict[str, Any], str] | None:
        """Capture is ending: the result screen being read (if any), once,
        as `(report, endReason)` (review m-14)."""
        reader = self.result_reader
        if reader is None:
            return None
        try:
            report = reader.finish(now)
        except Exception:  # predictions must never stop opponent monitoring
            reader.disarm()
            return None
        return None if report is None else (report, reader.diagnostics["endReason"])

    def _candidate(self, bgr, now, layout, score, *, matched=False, fired=False, kind_ignored=False, code=None):
        """Candidate evidence of this frame, or None when it shows no VS."""
        if not (fired or kind_ignored or code or (score is not None and score >= CANDIDATE_T)):
            return None
        geometry, rect = self.geometry, self.geometry.rect
        badge = layout.get("badge") if layout is not None else None
        since = now - self.gate.last_trigger_time
        return {"state": "armed" if geometry.state == "armed_provisional" else geometry.state,
                "score": score, "matched": matched, "fired": fired, "blocked": self.gate.blocked,
                "kindIgnored": kind_ignored, "code": code,
                "sinceFireS": round(since, 1) if math.isfinite(since) else None,
                "frameWidth": bgr.shape[1], "frameHeight": bgr.shape[0],
                "gameRect": pixel_rect(rect) if rect is not None else None,
                "gameAspect": round(rect[2] / rect[3], 4) if rect is not None else None,
                "layoutAspect": round(layout["gameAspect"], 4) if layout is not None else None,
                "kind": layout_kind(Badge(**badge)) if badge else None,
                "learnedLayout": layout is not None and layout["layoutSource"] == "learned",
                "learningEnabled": self.learner.enabled}

    def _shadow_score(self, bgr):
        """Score the closest-aspect layout on a mismatched game, for diagnostics
        only: it never arms, fires or fails the monitor."""
        rect = self.geometry.rect
        layouts = [layout for layout in self.geometry.layouts if layout["trigger"]["kind"] == "vs_edge_orientation"]
        if rect is None or not layouts:
            return None, None
        aspect = rect[2] / rect[3]
        layout = min(layouts, key=lambda item: aspect_gap(aspect, item["gameAspect"]))
        if aspect_gap(aspect, layout["gameAspect"]) > SHADOW_ASPECT_TOL:
            return layout, None
        try:
            return layout, self._matcher(layout).score(bgr, rect)
        except ValueError:  # the saved badge crop does not fit this game shape
            return layout, None

    def _process_game_frame(self, bgr, now):
        self.last_match = None
        self.geometry.process(bgr, now)
        event = self.geometry.event(now)
        if event is not None:
            self.events.append(("geometry", event))
        layout, rect = self.geometry.layout, self.geometry.rect
        if layout is None or rect is None:
            self.gate.observe(False, now)
            state = self.geometry.state
            code, kind_ignored = None, False
            if state == "aspect_unknown":
                learned = self.learner.process(bgr, now, self.geometry)
                learning_events = self.learner.take_events()
                self.events.extend(learning_events)
                kind_ignored = self.learner.ignored_kind
                code = next((payload["reason"] for kind, payload in learning_events
                             if kind == "learning" and payload["status"] == "rejected"), None)
                if learned is not None:
                    layout, wire, confirmation, confirmation_rect = learned
                    self._matcher(layout)
                    self.geometry.layout = layout
                    self.geometry.state = "armed" if self.geometry.frames >= 20 else "armed_provisional"
                    self.geometry.mismatch_frames = 0
                    # Finder confirmation is three consecutive frames, stricter than the gate.
                    self.gate.observe(True, now)
                    fired = self.gate.observe(True, now)
                    self.events.append(("layout_learned", {"calibrationId": self.primary["profileCalibrationId"],
                                                          "layout": wire, "triggerId": None}))
                    self.learner.reset()
                    self.matchers = {item["layoutId"]: self.matchers[item["layoutId"]] for item in self.geometry.layouts
                                     if item["layoutId"] in self.matchers}
                    if fired:
                        self._own_battle(confirmation, confirmation_rect, layout, now)
                    self._sample = self._candidate(bgr, now, layout, None, matched=True, fired=fired, code="LAYOUT_LEARNED")
                    if fired:
                        self.battle_capture_at = now
                        data_rect = ratio_rect(layout["regions"]["nicknameRegion"], confirmation.shape[1], confirmation.shape[0], confirmation_rect)
                        return self._vs_capture(crop(confirmation, data_rect))
                    return None
            elif self.geometry.state == "aspect_mismatch":
                self.learner.buffer(bgr, now, self.geometry)
            elif self.geometry.state == "no_game":
                self.learner.clear_evidence()
            if state in ("aspect_mismatch", "aspect_unknown"):
                shadow, score = self._shadow_score(bgr)
                self._sample = self._candidate(bgr, now, shadow, score, kind_ignored=kind_ignored, code=code)
            return None
        if self.learner.active:
            self.learner.reset()
        else:
            self.learner.clear_evidence()
        matcher = self._matcher(layout)
        if layout["trigger"]["kind"] == "vs_edge_orientation":
            score = matcher.score(bgr, rect)
            self.last_match = MatchResult(score >= ORIENT_T, score, None, None, None, None,
                                          "pass" if score >= ORIENT_T else "structure_below_threshold", "vs_orientation")
        else:
            outer = ratio_rect(layout["regions"]["trigger"], bgr.shape[1], bgr.shape[0], rect)
            inner = ratio_rect(matcher.inner_ratio, bgr.shape[1], bgr.shape[0], outer)
            self.last_match = matcher.evaluate(crop(bgr, inner))
        fired = self.gate.observe(self.last_match.matched, now)
        orientation = layout["trigger"]["kind"] == "vs_edge_orientation"
        # Structural scores have their own scale: only their matches are candidates.
        evidence = self.last_match.score if orientation or self.last_match.matched else None
        self._sample = self._candidate(bgr, now, layout, evidence, matched=self.last_match.matched, fired=fired)
        if not fired:
            self._take_battle_zone(bgr, now, layout["regions"]["topLeftEvidenceRegion"], rect)
            return None
        self.battle_capture_at = now
        self._own_battle(bgr, rect, layout, now)
        data_rect = ratio_rect(layout["regions"]["nicknameRegion"], bgr.shape[1], bgr.shape[0], rect)
        return self._vs_capture(crop(bgr, data_rect))

    def take_events(self):
        events, self.events = self.events, []
        return events

    def _take_battle_zone(self, bgr, now, region, parent) -> None:
        """The second zone of the last VS fire: once the VS is gone and the battle screen
        is up (BATTLE_CAPTURE_DELAY), at most until BATTLE_CAPTURE_DEADLINE."""
        fired_at = self.battle_capture_at
        if fired_at is None or now - fired_at < BATTLE_CAPTURE_DELAY:
            return
        if now - fired_at > BATTLE_CAPTURE_DEADLINE:
            self.battle_capture_at = None
            return
        if self.last_match is not None and self.last_match.matched:
            return
        self.battle_capture_at = None
        try:
            region = {**region, "height": min(1.0 - region["y"], region["height"] * BATTLE_ZONE_GROWTH)}
            zone = ratio_rect(region, bgr.shape[1], bgr.shape[0], parent)
            self.battle_capture = encode_action_png(crop(bgr, zone), self.limits)
        except Exception:  # the VS capture stays the search's fallback
            self.battle_capture = None

    def take_battle_capture(self) -> tuple[bytes, int, int] | None:
        """`(png, width, height)` of the second zone, once per VS fire."""
        capture, self.battle_capture = self.battle_capture, None
        return capture

    def take_triggered(self) -> bool:
        triggered = self.triggered
        self.triggered = False
        return triggered


