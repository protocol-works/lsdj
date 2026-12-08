"""Per-deck inference sidecar (Phase 2 part 4, ADR-0019).

The Rust shell (`src-tauri/src/sidecar.rs`) spawns this process per deck and
accepts its loopback-TCP connection. It runs the UNCHANGED `run_deck_worker`
generation loop (`worker.py`) with its `cmd_queue` / `out_queue` bridged to the
socket — so the inference loop is identical to the multiprocessing path; only the
transport differs.

Wire protocol (mirrors `src-tauri/src/sidecar.rs`):

    [u8 type][u32 little-endian length][length bytes payload]

- PCM (sidecar → engine): the worker's ``('audio', bytes)`` — interleaved-stereo
  f32 LE @ 48 kHz.
- STATUS (sidecar → engine): the worker's ``('status', dict)`` as UTF-8 JSON.
- CONTROL (engine → sidecar): a deck command (``play``/``stop``/``set_style``…)
  as UTF-8 JSON.

The transport (framing + the queue adapters) is testable against a socketpair
with a fake engine — no model, no Rust; see `tests/test_sidecar.py`. The
model-loaded round-trip is a native-checklist item.
"""

import argparse
import inspect
import json
import queue
import re
import socket
import struct
import sys
import threading

from .engine import DeckEngine, is_a2a_model
from .worker import run_deck_worker

FRAME_PCM = 1
FRAME_STATUS = 2
FRAME_CONTROL = 3
# Engine → sidecar: a style-sample embed (M15). Binary, not JSON, because it
# carries raw PCM: [u32 LE id length][id utf-8][interleaved f32 LE PCM].
FRAME_EMBED = 4
# Engine → sidecar: live A2A audio tap for MRT3 cross-deck accompaniment:
# [u32 LE epoch][interleaved f32 LE PCM @ 48 kHz].
FRAME_AUDIO_IN = 5
# Sidecar → engine: generated A2A accompaniment tagged with its epoch so the
# shell reader discards pre-epoch frames across mode transitions:
# [u32 LE epoch][interleaved f32 LE PCM @ 48 kHz].
FRAME_A2A_PCM = 6

# u8 frame type, u32 little-endian payload length.
_HEADER = struct.Struct("<BI")


def write_frame(sock: socket.socket, frame_type: int, payload: bytes) -> None:
    """Send one framed message. `sendall` is atomic enough here: the worker loop
    is the only writer, so frames never interleave."""
    sock.sendall(_HEADER.pack(frame_type, len(payload)) + payload)


def read_frame(reader) -> tuple[int, bytes] | None:
    """Read one framed message from a buffered reader (`sock.makefile('rb')`), or
    None on a clean EOF / truncation at a frame boundary."""
    head = reader.read(_HEADER.size)
    if len(head) < _HEADER.size:
        return None
    frame_type, length = _HEADER.unpack(head)
    payload = reader.read(length)
    if len(payload) < length:
        return None
    return frame_type, payload


class SocketOutQueue:
    """`run_deck_worker`'s `out_queue`, writing to the socket: ``('audio', bytes)``
    → a PCM frame, ``('status', dict)`` → a status frame."""

    def __init__(self, sock: socket.socket) -> None:
        self._sock = sock
        self._lock = threading.Lock()

    def put(self, item: tuple[str, object]) -> None:
        kind, payload = item
        with self._lock:
            if kind == "audio":
                write_frame(self._sock, FRAME_PCM, payload)  # type: ignore[arg-type]
            elif kind == "a2a_audio":
                epoch, pcm = payload  # type: ignore[misc]
                write_frame(
                    self._sock,
                    FRAME_A2A_PCM,
                    int(epoch).to_bytes(4, "little") + pcm,
                )
            elif kind == "status":
                write_frame(
                    self._sock, FRAME_STATUS, json.dumps(payload).encode("utf-8")
                )


class SocketCmdQueue:
    """`run_deck_worker`'s `cmd_queue`, fed from the socket: a daemon thread parses
    CONTROL frames into an internal queue; `get` / `get_nowait` delegate to it (so
    the worker's blocking/throttle semantics are unchanged). A socket close enqueues
    a synthetic ``shutdown`` so the worker exits cleanly."""

    def __init__(self, reader) -> None:
        self._queue: queue.Queue = queue.Queue()
        self._reader = reader
        self._thread = threading.Thread(target=self._pump, daemon=True)
        self._thread.start()

    def _pump(self) -> None:
        while True:
            frame = read_frame(self._reader)
            if frame is None:
                self._queue.put({"type": "shutdown"})
                return
            frame_type, payload = frame
            if frame_type == FRAME_EMBED:
                # Style-sample embed (M15): [u32 LE id length][id][PCM] → an
                # embed_sample command the worker handles like the WS path's.
                if len(payload) < 4:
                    continue
                id_len = int.from_bytes(payload[:4], "little")
                sample_id = payload[4 : 4 + id_len].decode("utf-8", "replace")
                pcm = bytes(payload[4 + id_len :])
                self._queue.put({"type": "embed_sample", "id": sample_id, "pcm": pcm})
                continue
            if frame_type == FRAME_AUDIO_IN:
                if len(payload) < 4:
                    continue
                epoch = int.from_bytes(payload[:4], "little")
                pcm = bytes(payload[4:])
                self._queue.put({"type": "a2a_input", "epoch": epoch, "pcm": pcm})
                continue
            if frame_type != FRAME_CONTROL:
                continue  # ignore other frames (forward-compatible)
            try:
                command = json.loads(payload)
            except json.JSONDecodeError:
                continue
            if isinstance(command, dict) and "type" in command:
                self._queue.put(command)

    def get(self, timeout=None):
        return self._queue.get(timeout=timeout)

    def get_nowait(self):
        return self._queue.get_nowait()


def run_sidecar(
    sock: socket.socket, deck_id: str, model: str, engine_factory=DeckEngine
) -> None:
    """Bridge `sock` to `run_deck_worker` for `deck_id` and run the generation loop
    until the socket closes. `engine_factory` is injectable for tests."""
    reader = sock.makefile("rb")
    cmd_queue = SocketCmdQueue(reader)
    out_queue = SocketOutQueue(sock)
    run_deck_worker(deck_id, model, cmd_queue, out_queue, engine_factory=engine_factory)


# --- Model tooling (the in-app model manager, issue #43) -------------------
#
# The Rust shell spawns this same binary to install Magenta assets without a
# terminal: `--init-resources` fetches the shared resources `mrt models init`
# pulls (musiccoca + spectrostream — a model cannot load without them), and
# `--download-model NAME` fetches an exported model. Both reuse the upstream
# `magenta_rt.cli.models_commands` code path verbatim (the HF repo, the file
# list, the source dispatch); the only addition is a machine-readable progress
# contract on stdout — one JSON object per line:
#
#   {"event": "stage", "stage": "init"|"download"}       # phase; UI keys the label
#   {"event": "file", "file": "<repo-relative path>"}    # a file started
#   {"event": "done"}                                     # success
#   {"event": "error", "message": "<cause>"}              # the reason, then exit 1
#
# The upstream code echoes human text and calls sys.exit(1) on failure; we route
# its click output into the progress contract and translate any exit/exception
# into an `error` line so the shell sees structured failure, not a dead pipe.

_ANSI_RE = re.compile(r"\x1b\[[0-9;]*m")


def _emit(obj: dict) -> None:
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()


def _invoke_mc_callback(callback, **kwargs) -> None:
    """Invoke a `magenta_rt.cli.models_commands` click callback, passing `a2a`
    only when the callback accepts it (keeps lightweight test stubs compatible)."""
    params = inspect.signature(callback).parameters
    if "a2a" not in params:
        kwargs.pop("a2a", None)
    callback(**kwargs)


def run_model_tooling(
    *,
    init_resources: bool = False,
    download_model: str | None = None,
    a2a: bool = False,
) -> None:
    """Install Magenta assets via the upstream `mrt models` code path, emitting
    the JSON progress contract. Raises SystemExit(1) on failure (after an
    `error` event that carries the tooling's own reason — `mrt` echoes the cause,
    e.g. an auth or network error, then exits). Resources are fetched first so a
    freshly downloaded model is actually loadable."""
    from magenta_rt import paths
    from magenta_rt.cli import models_commands as mc

    import click  # noqa: PLC0415 - deferred; only the tooling modes need it

    root = str(paths.magenta_home())
    source = mc._DEFAULT_SOURCE
    model_is_a2a = a2a or (download_model is not None and is_a2a_model(download_model))
    # The `models` group's commands, reached by name (a `checkpoints.download`
    # shadows the module-level `download`, so the group registry is the safe
    # handle).
    init_cmd = mc.models.commands["init"]
    download_cmd = mc.models.commands["download"]

    # Upstream `_apply_a2a_config()` mutates module-level repo/prefix globals
    # in place without restoring them. Snapshot them so an `init --a2a` (which
    # fetches the superset resources covering both MRT2 and MRT3) never hijacks
    # a subsequent MRT2 `download` in the same process.
    saved_mc_globals = {
        attr: getattr(mc, attr)
        for attr in (
            "_GCS_BUCKET",
            "_GCS_CHECKPOINTS_PREFIX",
            "_GCS_MODELS_PREFIX",
            "_GCS_CHECKPOINTS_DL_PREFIX",
            "_HF_REPO_NAME",
            "_HF_REVISION",
        )
        if hasattr(mc, attr)
    }

    # The last human line the tooling printed — surfaced as the failure cause if
    # it exits non-zero. Stage labels carry the user-facing wording (keyed in the
    # frontend), so these messages are diagnostics, not localised UI.
    last_message: list[str] = []

    def echo(message: object = "", *_args, **_kwargs) -> None:
        text = _ANSI_RE.sub("", str(message)).strip()
        if not text:
            return
        if text.startswith("Downloading ") and text.endswith("…"):
            _emit(
                {
                    "event": "file",
                    "file": text[len("Downloading ") :].rstrip("… ").strip(),
                }
            )
        else:
            last_message.append(text)

    saved_echo = click.echo
    click.echo = echo
    try:
        if init_resources:
            _emit({"event": "stage", "stage": "init"})
            try:
                # Fetch from the MRT3 resource tree (a strict superset of MRT2's
                # resources: includes both spectrostream_encoder.mlxfn and the
                # MRT3 streaming step encoder + mapper).
                _invoke_mc_callback(
                    init_cmd.callback,
                    download_path=root,
                    source=source,
                    a2a=True,
                )
            finally:
                for attr, val in saved_mc_globals.items():
                    setattr(mc, attr, val)
        if download_model:
            _emit({"event": "stage", "stage": "download"})
            try:
                _invoke_mc_callback(
                    download_cmd.callback,
                    name=download_model,
                    download_path=root,
                    source=source,
                    a2a=model_is_a2a,
                )
            finally:
                for attr, val in saved_mc_globals.items():
                    setattr(mc, attr, val)
    except SystemExit as exc:
        cause = last_message[-1] if last_message else "install failed"
        _emit({"event": "error", "message": f"{cause} (exit {exc.code})"})
        raise SystemExit(1) from exc
    except Exception as exc:  # noqa: BLE001 - any failure becomes a progress error
        _emit({"event": "error", "message": str(exc)})
        raise SystemExit(1) from exc
    finally:
        click.echo = saved_echo
    _emit({"event": "done"})


def run_stem_model_tooling(model_id: str) -> None:
    """Download a pure-MLX stem separation model, emitting the same JSON
    progress events as `run_model_tooling`."""
    from . import stems

    def _emit(payload: dict) -> None:
        print(json.dumps(payload), flush=True)

    _emit({"event": "stage", "stage": "download"})
    try:
        stems.download_stem_model(
            model_id,
            on_file=lambda filename: _emit({"event": "file", "file": filename}),
        )
    except Exception as exc:  # noqa: BLE001
        _emit({"event": "error", "message": str(exc)})
        raise SystemExit(1) from exc
    _emit({"event": "done"})


def main(argv=None) -> None:
    parser = argparse.ArgumentParser(description="LSDJ per-deck inference sidecar")
    # Deck-sidecar arguments. Not required, so the same binary can run the
    # model-tooling modes below (issue #43) without a deck/port.
    parser.add_argument("--deck", help="deck id (e.g. a or b)")
    parser.add_argument("--model", help="model name (e.g. mrt2_small)")
    parser.add_argument(
        "--port",
        type=int,
        help="loopback TCP port the shell is listening on",
    )
    parser.add_argument(
        "--init-resources",
        action="store_true",
        help="fetch the shared model resources, emit JSON progress, then exit",
    )
    parser.add_argument(
        "--download-model",
        metavar="NAME",
        help="download an exported Magenta model, emit JSON progress, then exit",
    )
    parser.add_argument(
        "--download-stem-model",
        metavar="NAME",
        help="download a pure-MLX stem separation model, emit JSON progress, then exit",
    )
    parser.add_argument(
        "--a2a",
        action="store_true",
        help="force A2A repository selection for model tooling",
    )
    args = parser.parse_args(argv)

    if args.download_stem_model:
        run_stem_model_tooling(args.download_stem_model)
        return

    if args.init_resources or args.download_model:
        run_model_tooling(
            init_resources=args.init_resources,
            download_model=args.download_model,
            a2a=args.a2a,
        )
        return

    missing = [
        name for name in ("deck", "model", "port") if getattr(args, name) is None
    ]
    if missing:
        parser.error(
            "the following arguments are required: "
            + ", ".join("--" + name for name in missing)
        )

    sock = socket.create_connection(("127.0.0.1", args.port))
    sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
    run_sidecar(sock, args.deck, args.model)


if __name__ == "__main__":
    main()
