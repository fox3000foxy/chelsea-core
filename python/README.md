# chelsea-core (Python)

Python (ctypes) binding for the Chelsea Core 48 kHz voice-conversion
engine — the phase-6 equivalent of the Node `chelsea-core` package's
phase-3 + phase-5 surface. Thin wrapper over the stable
`chelsea_audio_*` C ABI v1 (`engine/include/chelsea_audio.h`); no
inference is duplicated in Python. Zero runtime dependencies
(stdlib only). **Not published** — no project license has been
selected (see the audit in `../ROADMAP.md`); `pyproject.toml`
deliberately declares no `license` field.

## Layout

- `chelsea_core/_core.py` — canonical ctypes binding
  (`ChelseaAudio`, embedding registry, `ChelseaError`,
  `synthetic_embedding`). The historical `engine/python/chelsea.py`
  is a shim re-exporting this module for in-repo compatibility.
- `chelsea_core/stream.py` — synchronous streaming: `FrameProcessor`,
  `PcmFrameProcessor`, `stream_samples`, `stream_pcm` (arbitrary
  chunk buffering into 960-sample frames, little-endian float32 PCM,
  `"pad"`/`"truncate"`/`"error"` final-frame policies, optional
  finish tail, pull-based bounded memory, cancellation without
  closing the handle).
- `chelsea_core/wav.py` — offline WAV: `decode_wav`, `encode_wav`,
  `convert_wav`. Input: integer PCM 8/16/24/32-bit and IEEE float
  32/64-bit (incl. WAVE_FORMAT_EXTENSIBLE), mono or stereo-averaged,
  8000–192000 Hz (non-48 kHz linearly resampled to 48 kHz — see the
  `wav.py` module docstring). Output: canonical 48 kHz mono WAV,
  `pcm16` (default) or raw `float32`.
- `chelsea_core/async_adapter.py` — asyncio adapter:
  `AsyncChelseaHandle` (sync handle serialized on a thread pool),
  `AsyncFrameProcessor`/`AsyncPcmFrameProcessor`,
  `astream_samples`/`astream_pcm`, `convert_wav_async`.
- `examples/convert_wav.py`, `examples/stream_demo.py`,
  `scripts/benchmark_offline.py`, `tests/` (stdlib `unittest`).

## Quick start (from source, no install)

```sh
cd /path/to/chelsea-core
export CHELSEA_LIB="$PWD/prebuilds/linux-x64-glibc/libchelsea.so.2"  # or rely on the staged prebuild
export CHELSEA_TEST_MODELS=/path/to/models   # staged public .onnx sessions

PYTHONPATH=python python3 - <<'PY'
from array import array
from chelsea_core import ChelseaAudio, convert_wav, synthetic_embedding

with ChelseaAudio("/path/to/models", synthetic_embedding()) as eng:
    result = convert_wav(eng, open("in.wav", "rb").read())
    open("out.wav", "wb").write(result.wav)
    print(result.stats.rtf, result.timings.convert_ms)
PY
```

`libchelsea` is located via `$CHELSEA_LIB`, then the bundled
`chelsea_core/_native/` directory (platform wheels, phase 8), then the
staged prebuild matching this host platform at
`prebuilds/<platform>-<arch>[-glibc]/` (relative to the source tree;
e.g. `prebuilds/linux-x64-glibc/libchelsea.so.2`,
`prebuilds/darwin-arm64/libchelsea.dylib`, `prebuilds/win32-x64/chelsea.dll`),
then the loader search path. See `../docs/distribution.md`. `synthetic_embedding()`
is a deterministic test embedding (dim 0 = 1), never a real voice.
Real-voice verification uses the seven built-ins
(`load_builtin_embedding()` / `register_builtin_embedding()`; see
`../docs/embeddings.md`).

Streaming example:

```python
from chelsea_core import stream_pcm

for f32le_chunk in stream_pcm(eng, byte_chunks):  # bytes may split samples
    sink.write(f32le_chunk)                       # f32le out, engine-native lengths
```

## Tests

Model-free (fake handles; native tests skip without models):

```sh
PYTHONPATH=python python3 -m unittest discover -s python/tests -v
```

Native parity + legacy parity (staged public models, synthetic
embeddings only, bounded timeouts recommended):

```sh
CHELSEA_LIB="$PWD/prebuilds/linux-x64-glibc/libchelsea.so.2" \
CHELSEA_TEST_MODELS=/path/to/models \
    PYTHONPATH=python timeout 300 python3 -m unittest discover -s python/tests -v
CHELSEA_LIB="$PWD/prebuilds/linux-x64-glibc/libchelsea.so.2" \
    timeout 120 python3 engine/tests/test_parity.py /path/to/models   # PASS 91680 (91200 + 480 flush frame, phase 10)
```

## Benchmark

```sh
CHELSEA_TEST_MODELS=/path/to/models python3 python/scripts/benchmark_offline.py --seconds 2
CHELSEA_TEST_MODELS=/path/to/models python3 python/scripts/benchmark_offline.py --wav in.wav
```

## Packaging (local investigation, not published)

`pyproject.toml` uses setuptools with zero runtime dependencies and
requires Python >= 3.10. Verified locally 2026-12-19 (host:
`/usr/bin/python3` 3.13 with setuptools 78 / wheel present; the
default venv `python3` on this host has neither pip nor setuptools,
so `--no-build-isolation` with the system Python is the offline
path — build isolation would need network to fetch the backend):

```sh
/usr/bin/python3 -m pip wheel --no-build-isolation --no-deps \
    -w "$TMPDIR/chelsea-py-wheel" python/
/usr/bin/python3 -m pip install --no-deps --target "$TMPDIR/chelsea-py-inst" \
    "$TMPDIR/chelsea-py-wheel"/*.whl
PYTHONPATH="$TMPDIR/chelsea-py-inst" python3 -c "import chelsea_core; print(chelsea_core.__file__)"
```

The wheel (`chelsea_core-0.1.0-py3-none-any.whl`) contains the
`chelsea_core` modules, the seven phase-9 built-in embeddings
(`builtins/*.f32` + `catalog.json`; owner-confirmed redistribution,
see `../docs/embeddings.md`), plus dist-info — no model weights,
native libraries (pure wheel), or license claim.

Platform wheels (phase 8): after staging native libraries with
`scripts/stage-prebuild.sh --python-native python/chelsea_core/_native`
(package-data `_native/*` in `pyproject.toml`), building with
`CHELSEA_WHEEL_PLAT_NAME=linux_x86_64` (see `setup.py`) produces a
`py3-none-linux_x86_64` wheel bundling the staged companions; the
loader finds them in `_native/` (verified locally 2026-12-19: clean-target
install + inference, ABI `0x00010100`). The pure wheel remains the
default when nothing is staged. Still local-only, still gated. An sdist can be
built the same way (`python3 -c "from setuptools import setup;
setup()" sdist` in `python/`); it additionally carries `tests/`,
`examples/`, and `scripts/` (see `MANIFEST.in`). Nothing is uploaded
anywhere, and no license is selected by packaging.
