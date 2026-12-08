"""Unit tests for multi-model MLX stem separation (`lsdj.stems`)."""

from __future__ import annotations

import base64
import pathlib

import numpy as np
import pytest

from lsdj import stems


def _make_sine_wav(
    sample_rate: int = 48_000, seconds: float = 0.5
) -> tuple[bytes, np.ndarray]:
    t = np.arange(int(sample_rate * seconds), dtype=np.float32) / sample_rate
    left = 0.35 * np.sin(2.0 * np.pi * 110.0 * t) + 0.25 * np.sin(
        2.0 * np.pi * 880.0 * t
    )
    right = 0.30 * np.cos(2.0 * np.pi * 110.0 * t) - 0.20 * np.sin(
        2.0 * np.pi * 440.0 * t
    )
    stereo = np.stack([left, right], axis=0).astype(np.float32)
    return stems.encode_float32_wav(stereo, sample_rate), stereo


def test_normalize_demucs_config_adapts_huggingface_schema() -> None:
    raw = {
        "format_version": 1,
        "model_name": "htdemucs",
        "source_artifacts": [{"checksum": "8726e21a", "signature": "955717e8"}],
        "per_model_classes": ["HTDemucsMLX"],
    }
    norm = stems.normalize_demucs_config(raw)
    assert "source_artifacts" not in norm
    assert "per_model_classes" not in norm
    assert norm["torch_signatures"] == ["955717e8"]
    assert norm["per_model_class"] == ["HTDemucs"]


def test_list_stem_models_reflects_disk_status(tmp_path: pathlib.Path) -> None:
    env = {"STEMS_HOME": str(tmp_path)}
    catalog = stems.list_stem_models(env=env)
    by_id = {row["id"]: row for row in catalog}
    assert set(by_id) == {"htdemucs", "htdemucs_ft", "htdemucs_6s", "mel_roformer"}
    assert all(not row["installed"] for row in catalog)

    ddir = tmp_path / "demucs"
    ddir.mkdir(parents=True)
    (ddir / "htdemucs.safetensors").write_bytes(b"weights")
    (ddir / "htdemucs_config.json").write_text("{}", encoding="utf-8")

    catalog_after = {row["id"]: row for row in stems.list_stem_models(env=env)}
    assert catalog_after["htdemucs"]["installed"] is True
    assert catalog_after["htdemucs"]["sizeBytes"] == 9
    assert catalog_after["htdemucs_ft"]["installed"] is False


def test_separate_4_stem_and_6_stem_conserve_exact_mix_residual() -> None:
    wav_bytes, mix_48k = _make_sine_wav(48_000, 0.25)

    def fake_4stem(mix_44k: np.ndarray) -> dict[str, np.ndarray]:
        return {
            "drums": mix_44k * 0.25,
            "bass": mix_44k * 0.30,
            "other": mix_44k * 0.15,
            "vocals": mix_44k * 0.20,  # deliberately sums to 0.90 to test residual fold
        }

    out4 = stems.separate_wav_bytes_sync(
        wav_bytes, "htdemucs", runner_override=fake_4stem
    )
    assert [s.name for s in out4] == ["drums", "bass", "other", "vocals"]
    assert [s.bus for s in out4] == ["drums", "bass", "other", "vocals"]

    reconstructed = np.zeros_like(mix_48k)
    for item in out4:
        arr, sr = stems.decode_wav_stereo(item.wav_bytes)
        assert sr == 48_000
        assert arr.shape == mix_48k.shape
        reconstructed += arr
    assert np.max(np.abs(reconstructed - mix_48k)) < 1e-6

    def fake_6stem(mix_44k: np.ndarray) -> dict[str, np.ndarray]:
        return {
            "drums": mix_44k * 0.2,
            "bass": mix_44k * 0.2,
            "other": mix_44k * 0.1,
            "vocals": mix_44k * 0.2,
            "guitar": mix_44k * 0.1,
            "piano": mix_44k * 0.1,
        }

    out6 = stems.separate_wav_bytes_sync(
        wav_bytes, "htdemucs_6s", runner_override=fake_6stem
    )
    assert [s.name for s in out6] == [
        "drums",
        "bass",
        "other",
        "vocals",
        "guitar",
        "piano",
    ]
    assert [s.bus for s in out6] == [
        "drums",
        "bass",
        "other",
        "vocals",
        "other",
        "other",
    ]


def test_mel_roformer_computes_exact_instrumental_complement() -> None:
    wav_bytes, mix_48k = _make_sine_wav(44_100, 0.2)

    def fake_roformer(mix_44k: np.ndarray) -> dict[str, np.ndarray]:
        return {"vocals": mix_44k * 0.4}

    out = stems.separate_wav_bytes_sync(
        wav_bytes, "mel_roformer", runner_override=fake_roformer
    )
    assert [s.name for s in out] == ["vocals", "instrumental"]
    assert [s.bus for s in out] == ["vocals", "other"]

    vocals, sr_v = stems.decode_wav_stereo(out[0].wav_bytes)
    inst, sr_i = stems.decode_wav_stereo(out[1].wav_bytes)
    expected_48k = stems.resample_stereo(
        mix_48k, 44_100, 48_000, exact_frames=vocals.shape[-1]
    )
    assert sr_v == 48_000 and sr_i == 48_000
    assert np.max(np.abs((vocals + inst) - expected_48k)) < 1e-6

    api_row = out[0].to_api_dict()
    assert base64.b64decode(api_row["wavBase64"]) == out[0].wav_bytes


def test_unknown_model_raises() -> None:
    wav_bytes, _ = _make_sine_wav(48_000, 0.1)
    with pytest.raises(stems.UnknownStemModel):
        stems.separate_wav_bytes_sync(wav_bytes, "not_a_model")
