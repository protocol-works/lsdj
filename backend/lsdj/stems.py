"""Multi-model MLX stem separation for Looming (`mlx-audio-separator`).

Supports four pure-MLX presets with zero PyTorch dependency:
- ``htdemucs``: fast 4-stem default (``drums``, ``bass``, ``other``, ``vocals``)
- ``htdemucs_ft``: fine-tuned 4-model ensemble HQ 4-stem
- ``htdemucs_6s``: 6-stem (``drums``, ``bass``, ``other``, ``vocals``, ``guitar``, ``piano``)
- ``mel_roformer``: Mel-Band RoFormer studio vocal + exact instrumental residual

Weights live under ``$STEMS_HOME`` (default
``~/Library/Application Support/LSDJ/stems``), downloaded on demand or via the
Model Manager from Hugging Face safetensors repositories. Separated stems are
returned as 48 kHz stereo IEEE-float WAVs with residual conservation so
unedited plies sum sample-accurately back to the original mix.
"""

from __future__ import annotations

import asyncio
import base64
from collections.abc import Callable
from dataclasses import dataclass
import hashlib
import io
import json
import logging
import math
import os
import pathlib
import tempfile
from typing import Any

import numpy as np
from scipy.signal import resample_poly
import soundfile as sf

logger = logging.getLogger(__name__)

TARGET_SAMPLE_RATE = 48_000
MODEL_SAMPLE_RATE = 44_100
DEFAULT_STEM_MODEL = "htdemucs"

STEM_BUS_FOR_ROLE: dict[str, str] = {
    "drums": "drums",
    "bass": "bass",
    "other": "other",
    "vocals": "vocals",
    "guitar": "other",
    "piano": "other",
    "instrumental": "other",
}


@dataclass(frozen=True)
class StemModelSpec:
    id: str
    label: str
    backend: str  # "demucs" | "roformer"
    repo_id: str
    stems: tuple[str, ...]
    residual_stem: str
    revision: str | None = None
    weight_size_bytes: int | None = None


STEM_MODELS: dict[str, StemModelSpec] = {
    "htdemucs": StemModelSpec(
        id="htdemucs",
        label="HTDemucs v4 (Fast · 4 stems)",
        backend="demucs",
        repo_id="ssmall256/demucs-mlx",
        stems=("drums", "bass", "other", "vocals"),
        residual_stem="other",
    ),
    "htdemucs_ft": StemModelSpec(
        id="htdemucs_ft",
        label="HTDemucs Fine-Tuned (HQ · 4 stems)",
        backend="demucs",
        repo_id="ssmall256/demucs-mlx",
        stems=("drums", "bass", "other", "vocals"),
        residual_stem="other",
    ),
    "htdemucs_6s": StemModelSpec(
        id="htdemucs_6s",
        label="HTDemucs 6-Stem (+ Guitar & Piano)",
        backend="demucs",
        repo_id="ssmall256/demucs-mlx",
        stems=("drums", "bass", "other", "vocals", "guitar", "piano"),
        residual_stem="other",
    ),
    "mel_roformer": StemModelSpec(
        id="mel_roformer",
        label="Mel-Band RoFormer (Studio Vocals)",
        backend="roformer",
        repo_id="mlx-community/mel-roformer-zfturbo-vocals-v1-mlx",
        revision="01bef2daebedf39937f552d6da68340fc979c9a0",
        weight_size_bytes=67_402_202,
        stems=("vocals", "instrumental"),
        residual_stem="instrumental",
    ),
}

INSTALLABLE_STEM_MODELS: tuple[str, ...] = tuple(STEM_MODELS.keys())


class StemSeparationError(Exception):
    """Raised when stem separation or weight loading fails."""


class UnknownStemModel(ValueError):
    """Raised when a caller requests an unknown stem separation preset."""


@dataclass(frozen=True)
class SeparatedStem:
    name: str
    bus: str
    wav_bytes: bytes

    def to_api_dict(self) -> dict[str, str]:
        return {
            "name": self.name,
            "bus": self.bus,
            "wavBase64": base64.b64encode(self.wav_bytes).decode("ascii"),
        }


def stems_dir(
    env: dict[str, str] | None = None,
    home: pathlib.Path | None = None,
) -> pathlib.Path:
    """Root folder for stem separation weights (`$STEMS_HOME` or app support)."""
    env_map = os.environ if env is None else env
    home_dir = pathlib.Path.home() if home is None else home
    override = env_map.get("STEMS_HOME", "").strip()
    if override:
        return pathlib.Path(override).expanduser()
    return home_dir / "Library" / "Application Support" / "LSDJ" / "stems"


def _demucs_dir(root: pathlib.Path) -> pathlib.Path:
    return root / "demucs"


def _roformer_model_dir(root: pathlib.Path) -> pathlib.Path:
    return root / "roformer" / "mel-roformer-zfturbo-vocals-v1-mlx"


def normalize_demucs_config(raw: dict[str, Any]) -> dict[str, Any]:
    """Adapt `ssmall256/demucs-mlx` JSON metadata to `mlx_audio_separator`'s
    strict `_SAFE_CACHE_REQUIRED_FIELDS` schema."""
    out = dict(raw)
    if "source_artifacts" in out:
        artifacts = out.pop("source_artifacts")
        if "torch_signatures" not in out and isinstance(artifacts, list):
            out["torch_signatures"] = [
                str(item["signature"])
                for item in artifacts
                if isinstance(item, dict) and "signature" in item
            ]
    if "per_model_classes" in out:
        classes = out.pop("per_model_classes")
        if "per_model_class" not in out and isinstance(classes, list):
            out["per_model_class"] = [str(cls).removesuffix("MLX") for cls in classes]
    return out


def is_model_installed(
    model_id: str,
    env: dict[str, str] | None = None,
    home: pathlib.Path | None = None,
) -> tuple[bool, int]:
    """Return `(installed, size_bytes)` for `model_id` on disk."""
    spec = STEM_MODELS.get(model_id)
    if spec is None:
        return False, 0
    root = stems_dir(env=env, home=home)
    if spec.backend == "demucs":
        ddir = _demucs_dir(root)
        weights = ddir / f"{spec.id}.safetensors"
        config = ddir / f"{spec.id}_config.json"
        if weights.is_file() and config.is_file():
            return True, weights.stat().st_size + config.stat().st_size
        return False, 0
    rdir = _roformer_model_dir(root)
    weights = rdir / "model.safetensors"
    config = rdir / "config.json"
    if (
        weights.is_file()
        and config.is_file()
        and (
            spec.weight_size_bytes is None
            or weights.stat().st_size == spec.weight_size_bytes
        )
    ):
        return True, weights.stat().st_size + config.stat().st_size
    return False, 0


def list_stem_models(
    env: dict[str, str] | None = None,
    home: pathlib.Path | None = None,
) -> list[dict[str, Any]]:
    """Catalog of supported stem models with on-disk installation status."""
    rows: list[dict[str, Any]] = []
    for spec in STEM_MODELS.values():
        installed, size_bytes = is_model_installed(spec.id, env=env, home=home)
        rows.append(
            {
                "id": spec.id,
                "label": spec.label,
                "stems": list(spec.stems),
                "installed": installed,
                "sizeBytes": size_bytes,
            }
        )
    return rows


def _sha256_file(path: pathlib.Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        while chunk := handle.read(1024 * 1024):
            digest.update(chunk)
    return digest.hexdigest()


def download_stem_model(
    model_id: str,
    on_file: Callable[[str], None] | None = None,
    env: dict[str, str] | None = None,
    home: pathlib.Path | None = None,
) -> pathlib.Path:
    """Ensure `model_id` weights are present under `stems_dir()`, downloading
    pure-MLX safetensors from Hugging Face when missing."""
    spec = STEM_MODELS.get(model_id)
    if spec is None:
        raise UnknownStemModel(f"unknown stem model '{model_id}'")
    installed, _ = is_model_installed(model_id, env=env, home=home)
    root = stems_dir(env=env, home=home)
    if spec.backend == "demucs":
        ddir = _demucs_dir(root)
        if installed:
            return ddir
        ddir.mkdir(parents=True, exist_ok=True)
        from huggingface_hub import hf_hub_download

        cfg_name = f"{spec.id}_config.json"
        st_name = f"{spec.id}.safetensors"
        if on_file is not None:
            on_file(cfg_name)
        cached_cfg = pathlib.Path(
            hf_hub_download(repo_id=spec.repo_id, filename=cfg_name)
        )
        raw_cfg = json.loads(cached_cfg.read_text(encoding="utf-8"))
        norm_cfg = normalize_demucs_config(raw_cfg)

        if on_file is not None:
            on_file(st_name)
        cached_st = pathlib.Path(
            hf_hub_download(repo_id=spec.repo_id, filename=st_name)
        )
        expected_sha = norm_cfg.get("safetensors_sha256")
        actual_sha = _sha256_file(cached_st)
        if isinstance(expected_sha, str) and actual_sha != expected_sha:
            raise StemSeparationError(
                f"SHA-256 mismatch for {st_name}: expected {expected_sha}, got {actual_sha}"
            )

        target_st = ddir / st_name
        target_cfg = ddir / cfg_name
        with tempfile.NamedTemporaryFile(
            dir=ddir, prefix=f".{st_name}.", delete=False
        ) as tmp_st:
            tmp_st_path = pathlib.Path(tmp_st.name)
            with cached_st.open("rb") as src:
                while chunk := src.read(4 * 1024 * 1024):
                    tmp_st.write(chunk)
        tmp_st_path.replace(target_st)

        cfg_bytes = json.dumps(norm_cfg, indent=2, sort_keys=True).encode("utf-8")
        with tempfile.NamedTemporaryFile(
            dir=ddir, prefix=f".{cfg_name}.", delete=False
        ) as tmp_cfg:
            tmp_cfg_path = pathlib.Path(tmp_cfg.name)
            tmp_cfg.write(cfg_bytes)
        tmp_cfg_path.replace(target_cfg)
        return ddir

    # Mel-Band RoFormer (`mlx-community/mel-roformer-zfturbo-vocals-v1-mlx`)
    rdir = _roformer_model_dir(root)
    if installed:
        return rdir
    rdir.parent.mkdir(parents=True, exist_ok=True)
    from mlx_audio_separator import hf_mel_roformer

    if on_file is not None:
        on_file("mel-roformer-zfturbo-vocals-v1-mlx/model.safetensors")
    entry = {
        "filename": "mel-roformer-zfturbo-vocals-v1-mlx",
        "repo_id": spec.repo_id,
        "revision": spec.revision,
        "weight_size_bytes": spec.weight_size_bytes,
    }
    return hf_mel_roformer.download_model(entry, rdir.parent)


def decode_wav_stereo(wav_bytes: bytes) -> tuple[np.ndarray, int]:
    """Decode WAV bytes into `(stereo_f32_channels_first, sample_rate)` with
    shape `(2, frames)`."""
    try:
        data, sr = sf.read(io.BytesIO(wav_bytes), dtype="float32", always_2d=True)
    except Exception as exc:  # noqa: BLE001
        raise ValueError(f"invalid audio file: {exc}") from exc
    if data.shape[0] == 0 or sr <= 0:
        raise ValueError("audio file has zero frames")
    if data.shape[1] == 1:
        stereo = np.repeat(data, 2, axis=1)
    else:
        stereo = data[:, :2]
    # Transpose (frames, 2) -> (2, frames) contiguous float32
    return np.ascontiguousarray(stereo.T, dtype=np.float32), int(sr)


def resample_stereo(
    audio: np.ndarray,
    orig_sr: int,
    target_sr: int,
    exact_frames: int | None = None,
) -> np.ndarray:
    """Polyphase resample `(2, T)` stereo float32 from `orig_sr` to `target_sr`."""
    if orig_sr == target_sr:
        out = audio
    else:
        g = math.gcd(orig_sr, target_sr)
        up = target_sr // g
        down = orig_sr // g
        out = resample_poly(audio, up, down, axis=-1).astype(np.float32, copy=False)
    if exact_frames is not None:
        cur = out.shape[-1]
        if cur > exact_frames:
            out = out[:, :exact_frames]
        elif cur < exact_frames:
            out = np.pad(out, ((0, 0), (0, exact_frames - cur)))
    return np.ascontiguousarray(out, dtype=np.float32)


def encode_float32_wav(
    stereo_channels_first: np.ndarray, sample_rate: int = TARGET_SAMPLE_RATE
) -> bytes:
    """Encode `(2, frames)` float32 audio as an IEEE-float stereo WAV."""
    interleaved = np.ascontiguousarray(stereo_channels_first.T, dtype="<f4")
    pcm = interleaved.tobytes()
    channels = 2
    byte_rate = sample_rate * channels * 4
    header = (
        b"RIFF"
        + (36 + len(pcm)).to_bytes(4, "little")
        + b"WAVEfmt "
        + (16).to_bytes(4, "little")
        + (3).to_bytes(2, "little")  # WAVE_FORMAT_IEEE_FLOAT
        + channels.to_bytes(2, "little")
        + sample_rate.to_bytes(4, "little")
        + byte_rate.to_bytes(4, "little")
        + (channels * 4).to_bytes(2, "little")
        + (32).to_bytes(2, "little")
        + b"data"
        + len(pcm).to_bytes(4, "little")
    )
    return header + pcm


def apply_residual_conservation(
    mix: np.ndarray,
    stems: dict[str, np.ndarray],
    residual_stem: str,
) -> dict[str, np.ndarray]:
    """Adjust `residual_stem` so `sum(stems.values()) == mix` sample-for-sample."""
    target_frames = mix.shape[-1]
    aligned: dict[str, np.ndarray] = {}
    for name, arr in stems.items():
        cur = arr.shape[-1]
        if cur > target_frames:
            aligned[name] = np.ascontiguousarray(
                arr[:, :target_frames], dtype=np.float32
            )
        elif cur < target_frames:
            aligned[name] = np.ascontiguousarray(
                np.pad(arr, ((0, 0), (0, target_frames - cur))), dtype=np.float32
            )
        else:
            aligned[name] = np.ascontiguousarray(arr, dtype=np.float32)

    total = np.zeros_like(mix, dtype=np.float32)
    for arr in aligned.values():
        total += arr
    residual = mix - total
    if residual_stem in aligned:
        aligned[residual_stem] = np.ascontiguousarray(
            aligned[residual_stem] + residual, dtype=np.float32
        )
    else:
        aligned[residual_stem] = np.ascontiguousarray(residual, dtype=np.float32)
    return aligned


def _separate_roformer_44k(
    model_dir: pathlib.Path, mix_44k: np.ndarray
) -> dict[str, np.ndarray]:
    """Chunked overlap-add Mel-Band RoFormer vocal inference at 44.1 kHz without
    CommonSeparator peak renormalization, preserving exact gain vs `mix_44k`."""
    import mlx.core as mx
    from mlx_audio_separator import hf_mel_roformer

    model_data = hf_mel_roformer.load_model_data(model_dir)
    runner = hf_mel_roformer.load_local_model(model_dir, model_data)
    chunk_size = int(model_data["inference"]["chunk_size"])
    num_overlap = max(1, int(model_data["inference"]["num_overlap"]))
    step = max(1, chunk_size // num_overlap)
    total = mix_44k.shape[-1]

    if total <= chunk_size:
        padded = np.pad(mix_44k, ((0, 0), (0, chunk_size - total)))
        pred = runner(mx.array(padded[None, ...], dtype=mx.float32))
        mx.eval(pred)
        vocals = np.asarray(pred)[0]
        if vocals.ndim == 3:
            vocals = vocals[0]
        vocals = vocals[:, :total].astype(np.float32, copy=False)
        return {"vocals": vocals}

    # Linear triangular window overlap-add across `chunk_size` windows
    ramp = np.linspace(0.0, 1.0, chunk_size // 2, endpoint=False, dtype=np.float32)
    window = np.concatenate([ramp, ramp[::-1]])
    if window.shape[0] < chunk_size:
        window = np.pad(window, (0, chunk_size - window.shape[0]), constant_values=1.0)
    window = np.maximum(window, 1e-4)

    pad_tail = (step - (total - chunk_size) % step) % step
    padded = np.pad(mix_44k, ((0, 0), (0, pad_tail + step)))
    padded_len = padded.shape[-1]
    acc = np.zeros((2, padded_len), dtype=np.float32)
    weight = np.zeros((padded_len,), dtype=np.float32)

    for start in range(0, padded_len - chunk_size + 1, step):
        chunk = padded[:, start : start + chunk_size]
        pred = runner(mx.array(chunk[None, ...], dtype=mx.float32))
        mx.eval(pred)
        out = np.asarray(pred)[0]
        if out.ndim == 3:
            out = out[0]
        out = out[:, :chunk_size]
        acc[:, start : start + chunk_size] += out * window[None, :]
        weight[start : start + chunk_size] += window

    vocals = (acc[:, :total] / np.maximum(weight[:total], 1e-6)[None, :]).astype(
        np.float32, copy=False
    )
    return {"vocals": vocals}


# Single cached Demucs separator so repeated stem separations reuse loaded MLX weights
# while switching presets evicts the previous model.
_cached_demucs: tuple[str, pathlib.Path, Any] | None = None
_separation_lock = asyncio.Lock()


def _load_or_get_demucs(model_id: str, demucs_cache_dir: pathlib.Path) -> Any:
    global _cached_demucs
    if (
        _cached_demucs is not None
        and _cached_demucs[0] == model_id
        and _cached_demucs[1] == demucs_cache_dir
    ):
        return _cached_demucs[2]

    from mlx_audio_separator.demucs_mlx.api import Separator as DemucsMLXSeparator

    prev = os.environ.get("MLX_AUDIO_SEPARATOR_DEMUCS_CACHE_DIR")
    os.environ["MLX_AUDIO_SEPARATOR_DEMUCS_CACHE_DIR"] = str(demucs_cache_dir)
    try:
        # `shifts=1` keeps Apple Silicon separation blazingly fast (~1-2s for 8 bars).
        sep = DemucsMLXSeparator(model=model_id, shifts=1, overlap=0.25, progress=False)
    finally:
        if prev is None:
            os.environ.pop("MLX_AUDIO_SEPARATOR_DEMUCS_CACHE_DIR", None)
        else:
            os.environ["MLX_AUDIO_SEPARATOR_DEMUCS_CACHE_DIR"] = prev
    _cached_demucs = (model_id, demucs_cache_dir, sep)
    return sep


def separate_wav_bytes_sync(
    wav_bytes: bytes,
    model_id: str = DEFAULT_STEM_MODEL,
    *,
    auto_download: bool = True,
    exact_residual: bool = True,
    runner_override: Callable[[np.ndarray], dict[str, np.ndarray]] | None = None,
    env: dict[str, str] | None = None,
    home: pathlib.Path | None = None,
) -> list[SeparatedStem]:
    """Separate `wav_bytes` into 48 kHz stereo float32 stem WAVs using `model_id`."""
    spec = STEM_MODELS.get(model_id)
    if spec is None:
        raise UnknownStemModel(f"unknown stem model '{model_id}'")

    audio_in, input_sr = decode_wav_stereo(wav_bytes)
    target_frames_48k = max(
        1, round(audio_in.shape[-1] * TARGET_SAMPLE_RATE / input_sr)
    )
    mix_48k = resample_stereo(
        audio_in, input_sr, TARGET_SAMPLE_RATE, exact_frames=target_frames_48k
    )

    frames_44k = max(1, round(audio_in.shape[-1] * MODEL_SAMPLE_RATE / input_sr))
    mix_44k = resample_stereo(
        audio_in, input_sr, MODEL_SAMPLE_RATE, exact_frames=frames_44k
    )

    if runner_override is not None:
        raw_stems_44k = runner_override(mix_44k)
    else:
        installed, _ = is_model_installed(model_id, env=env, home=home)
        if not installed:
            if not auto_download:
                raise StemSeparationError(
                    f"stem model '{model_id}' is not installed yet"
                )
            model_path = download_stem_model(model_id, env=env, home=home)
        else:
            root = stems_dir(env=env, home=home)
            model_path = (
                _demucs_dir(root)
                if spec.backend == "demucs"
                else _roformer_model_dir(root)
            )

        try:
            if spec.backend == "demucs":
                sep = _load_or_get_demucs(spec.id, model_path)
                _, raw_stems_44k = sep.separate_tensor(mix_44k, return_mx=False)
            else:
                raw_stems_44k = _separate_roformer_44k(model_path, mix_44k)
        except Exception as exc:  # noqa: BLE001
            raise StemSeparationError(f"stem separation failed: {exc}") from exc

    stems_48k: dict[str, np.ndarray] = {}
    for name, arr_44k in raw_stems_44k.items():
        key = name.lower()
        stems_48k[key] = resample_stereo(
            np.asarray(arr_44k, dtype=np.float32),
            MODEL_SAMPLE_RATE,
            TARGET_SAMPLE_RATE,
            exact_frames=target_frames_48k,
        )

    if spec.backend == "roformer" and "instrumental" not in stems_48k:
        vocals_48k = stems_48k.get("vocals", np.zeros_like(mix_48k))
        stems_48k["instrumental"] = mix_48k - vocals_48k
    elif exact_residual:
        stems_48k = apply_residual_conservation(mix_48k, stems_48k, spec.residual_stem)

    ordered: list[SeparatedStem] = []
    for role in spec.stems:
        arr = stems_48k.get(role)
        if arr is None:
            continue
        ordered.append(
            SeparatedStem(
                name=role,
                bus=STEM_BUS_FOR_ROLE.get(role, "other"),
                wav_bytes=encode_float32_wav(arr, TARGET_SAMPLE_RATE),
            )
        )
    return ordered


async def separate_wav_bytes(
    wav_bytes: bytes,
    model_id: str = DEFAULT_STEM_MODEL,
    *,
    auto_download: bool = True,
    exact_residual: bool = True,
) -> list[SeparatedStem]:
    """Serialised async wrapper around `separate_wav_bytes_sync`."""
    if model_id not in STEM_MODELS:
        raise UnknownStemModel(f"unknown stem model '{model_id}'")
    async with _separation_lock:
        return await asyncio.to_thread(
            separate_wav_bytes_sync,
            wav_bytes,
            model_id,
            auto_download=auto_download,
            exact_residual=exact_residual,
        )
