# MRT3 live accompaniment API — architecture & integration findings

Evaluated on `magenta-rt 3.0.0` (MLX backend, Apple Silicon), 2026-12-08.
Upstream references: `MODEL-MRT3.md`, `docs/audio_to_audio.md`,
`magenta_rt/mlx/system.py`, `examples/hello_a2a/`.

## Architectural comparison: MRT3 vs MRT2

| Dimension | MRT2 (`mrt2_small` 230M, `mrt2_base` 2.4B) | MRT3 (`mrt3_base` 2.3B) |
| --------- | ------------------------------------------- | ----------------------- |
| **Inference class (`magenta-rt 3.0.0`)** | `MagentaRTSystemStdMlxfn` (replaces 2.x `MagentaRT2SystemMlxfn`) | `MagentaRTSystemA2AMlxfn` |
| **Core paradigm** | Streaming **MIDI + Style → Audio** | Full-duplex **Audio-to-Audio (A2A) Live Accompaniment** |
| **Audio codec & frame rate** | 48 kHz stereo `SpectroStream`, 25 Hz (40 ms / 1 920 frames), 12 output RVQ levels | Same 48 kHz stereo `SpectroStream` decoder (12 output RVQ levels) **plus** causal streaming step encoder (`spectrostream_encoder_step.mlxfn`, 8 input RVQ levels, 1-frame / 40 ms encoder prime delay) |
| **Conditioning channels** | 12 MusicCoCa RVQ tokens + 128 MIDI pitch slots (`-1, 0, 1, 2, 3`) + 1 binary drum flag (`-1, 0, 1`) | 8 input `SpectroStream` RVQ tokens (`-1` when masked/standalone) + 12 MusicCoCa RVQ tokens (top 4 active during live A2A accompaniment matching `HelloA2A`'s `style_resolution = 4`, all 12 in standalone; text prompts projected via `mapper.tflite` with `use_mapper=True`) + 1 target stem-role token (`bass`, `drums`, `other`, `+`-combinations, or `-1` auto; default `bass+drums+other`) |
| **MIDI / drum-pianoroll inputs** | Supported (`notes`, `drums`) | **Removed** — rhythm, tempo, and harmony are inferred directly from live input audio + target stem role |
| **Conditioning Encoder** (`mrt2_base` vs `mrt3_base`) | **4 layers × 1024d**, FFN 4096, 8 heads × 128, `horizon=25` (1 s/layer) | **10 layers × 3072d**, FFN 8192, 24 heads × 128, `horizon=50` (2 s/layer → **40 s input receptive field**) |
| **Temporal Decoder** (`mrt2_base` vs `mrt3_base`) | **20 layers × 3072d**, FFN 8192, 24 heads × 128, `horizon=25` (**20 s output RF**) | **10 layers × 3072d**, FFN 8192, 24 heads × 128, `horizon=50` self-attention + streaming cross-attention to encoder (**20 s output RF**, **40 s input RF**) |
| **Depth Decoder** | 6 layers × 1024d, FFN 4096, 8 heads × 128 (12 RVQ tokens/frame) | Identical (6 layers × 1024d, FFN 4096, 8 heads × 128) |
| **Positional encoding & sinks** | NoPE (`use_rope=False`) + 1 learned attention-sink embedding | **RoPE** (`use_rope=True`) + learned attention-sink **scalars** (`use_attention_sink_scalars=True`) |
| **Discretized CFG tokens** | `musiccoca`, `notes`, `drums` ∈ `[-1, 7]` (step 1.0) | `musiccoca` ∈ `[-1, 4]` (step 0.2), `audio` ∈ `[0, 2]` (step 0.1), `role` ∈ `[-1, 4]` (step 0.2) — single-pass CFG distillation |
| **Reference operating point** | `temp=1.1`, `top_k=50`, `cfg_musiccoca=1.6`, `cfg_notes=2.4`, `cfg_drums=4.0` | `temp=1.0`, `top_k=30`, `dad_alpha=1.0` ("Coherence"), `role="bass+drums+other"`, `style_rvq_levels=4` (live A2A) / `None` (standalone), `cfg_musiccoca=1.4`, `cfg_audio=0.6`, `cfg_role=3.6` (`examples/hello_a2a/HelloA2aProcessor.h`) |
| **Weights & RAM** | `mrt2_small`: ~443 MB (~2 GB RAM); `mrt2_base`: ~2.8 GB (~6 GB RAM) | `mrt3_base`: ~2.71 GB 8-bit quantized `.mlxfn` (~6 GB RAM) |

## Causal anticipation & cross-deck phase alignment

MRT3 solves real-time accompaniment latency without an external BPM clock through
three training mechanisms:

1. **8-frame (320 ms) causal anticipation (`input_delay=8`)**: at 25 Hz frame
   index $i$, the model predicts output accompaniment frame $x_i$ conditioned on
   live input audio only up to frame $i - 8$, creating a 320 ms causal compute
   and transport budget so accompaniment lands **on the beat** rather than 320 ms
   late. (Mechanistic interpretability of `mrt3_base` shows two orthogonal 2D
   oscillatory clock subspaces in the 3072d residual stream: one tracking the
   partner's tempo/phase via cross-attention, and one tracking its own tempo via
   self-attention.)
2. **Distance-Aware Dropout (`dad_alpha=0.9` during training, `temporal_self_attention_dropout_prob=0.999`)**
   plus decoder noise injection prevent autoregressive exposure bias during
   training. Notably, `mrt3_base.mlxfn` exports `dad_alpha` as a live runtime
   input (`signature_has_dad_alpha=true`): leaving `MagentaRTSystemMlxfn` at the
   training default (`0.9`) applies deterministic inference-time decay
   ($\text{keep\_prob}(d) = 0.001 + 0.9^d$, a ~260 ms half-life that drops
   self-attention to 7.3% at 1 s) and causes short-horizon arpeggiation when
   partner audio does not supply continuous harmony. Matching `HelloA2A`
   (`HelloA2aProcessor.h`), LSDJ defaults `dad_alpha` (**Coherence**) to `1.0`
   (preserving the full 20 s output memory) and exposes `[0.80, 1.00]` in the
   Performance Drawer and MCP `set_a2a`, paired with `HelloA2A`'s
   `role="bass+drums+other"` (`target_role=6`) and `style_rvq_levels=4`
   (`style_resolution=4`, cutting live A2A note-onset density by ~31% on `"deep house"`
   while keeping `use_mapper=True` on text prompts so output RMS stays full).
3. **Single-pass CFG distillation + 8-bit quantization** collapse multi-branch
   classifier-free guidance into learned conditioning tokens so each 40 ms step
   runs in a single forward pass (<40 ms/frame on M2 Max / M3 Max / M4 Pro / M5).

### Exact sample alignment inside `lsdj-engine`

Because Deck A and Deck B mix inside `Engine::render_inner` (`src-tauri/engine/src/lib.rs`)
*before* the output ring and `cpal` device callback, hardware output latency
cancels out identically across both decks:

- When `Engine::start_a2a_follow(follower, tap_producer)` runs at render sample
  $t = 0$:
  1. `Engine` flushes `follower`'s ring and sets `a2a_countdown = 15_360` frames
     (`8 × 1 920` = `320.000 ms`), outputting silence during the countdown.
  2. `Engine::render_inner` wait-free pushes the opposite deck's pre-EQ/pre-FX
     channel-head signal (`pairs[1 - follower]`) into `a2a_taps[follower]`.
- `MagentaRTSystemA2AMlxfn._encode_stream` primes its causal step encoder on the
  first 40 ms input chunk (`a_0`, samples `0..1 920`) and emits its first
  generated 40 ms output chunk (`b_out_0`) immediately upon receiving the second
  40 ms input chunk (`a_1`, samples `1 920..3 840`).
- `b_out_0` was trained to align with source frame `a_{0 + 8} = a_8` (starting at
  sample `8 × 1 920 = 15 360` = `320 ms`).
- `a_1` finishes rendering at $t = 80\text{ ms}$, leaving **$320 - 80 = 240\text{ ms}$**
  for loopback TCP + one MLX forward pass before `a2a_countdown` reaches zero at
  sample `15 360`, where `RingConsumer` releases `b_out_0[0]` on the exact same
  mix sample as `a_8[0]`.

### Live input alignment

The live input (a microphone or line-in, `src-tauri/engine/src/input.rs`) is
summed into the same tap, so a follower accompanies a musician as well as the
opposite deck. Its alignment reference is different. A tapped deck and the
follower share the output path, so their latencies cancel; a musician is heard
in the room *before* the engine captures them ($L_{in}$: converter, capture
buffer, the input ring's cushion) and the follower is heard *after* it renders
($L_{out}$: the ~75 ms output ring, device buffer, converter). Left alone, the
accompaniment would land $L = L_{in} + L_{out}$ behind the player.

`Engine::start_a2a_follow(follower, tap, lead_frames)` takes $L$ as a **lead**:

- the countdown shortens to `A2A_ANTICIPATION_FRAMES - lead_frames`, so
  `b_out_k` is heard when the musician plays source frame `k + 8`;
- the tapped deck is delayed by `lead_frames` inside the tap, so the tap stays
  a picture of the room — the deck as the speakers play it against the
  musician as the microphone hears them — and the follower stays sample-aligned
  with the deck in the mix.

The lead comes from the input's **Latency compensation** setting (default
120 ms, capped at `A2A_MAX_LEAD_FRAMES` = 160 ms so the first step's inference
round trip still fits the countdown) while the input is open, and is zero
otherwise — exactly the cross-deck behaviour above. $L$ depends on the audio
hardware, so it is a setting to tune by ear, not a constant
(`docs/live-input-hardware-checklist.md`). A player who hears themselves only
through **Monitor** sets it to zero: their reference is then the mix itself.

## LSDJ integration notes

- **Storage migration (`magenta-rt-v3`)**: `magenta-rt 3.0.0` moved its default
  data path from `MAGENTA_HOME/magenta-rt-v2` to `MAGENTA_HOME/magenta-rt-v3`.
  `models::ensure_magenta_home` (`src-tauri/src/models.rs`) and `just migrate-models`
  automatically migrate an existing `magenta-rt-v2` folder in place so installed
  `mrt2_small` / `mrt2_base` weights carry over without re-downloading. MRT2
  decks remain ready immediately; installing `mrt3_base` triggers `--init-resources --a2a`
  to add MRT3's `mapper.tflite` and `spectrostream_encoder_step` weights.
- **Upstream CLI global mutation**: `magenta_rt.cli.models_commands._apply_a2a_config()`
  mutates module-level HuggingFace repo globals in place without resetting them.
  `backend/lsdj/sidecar.py` snapshots and restores those globals around
  `init_resources` / `download` so A2A resource fetches never corrupt MRT2
  downloads in the same process.
- **Standalone fallback & feedback prevention**: `A2aCoordinator` (`src-tauri/src/a2a.rs`)
  engages the cross-deck tap whenever an `mrt3_base` deck is playing in Realtime
  mode with `a2a.follow = true` and the opposite deck is audible (track, live
  stream, or loop pad). When Follow is off or the opposite deck stops, the
  worker falls back seamlessly to masked-input standalone generation
  (`input_audio=None`) while preserving its autoregressive `model_state`. If both
  decks run `mrt3_base` with Follow enabled, `plan_a2a_active` prevents circular
  feedback so only one deck taps the other at a time.
