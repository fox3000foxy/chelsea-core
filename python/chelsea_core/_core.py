"""Minimal Python (ctypes) binding for the Chelsea Core C ABI.

Thin wrapper over the stable ``chelsea_audio_*`` C ABI v1 (see
``engine/include/chelsea.h`` / ``chelsea_audio.h``): no inference is
duplicated in Python. The embedding registry mirrors the C, Node and
JNI APIs. Streaming (arbitrary chunk buffering, f32le PCM) lives in
:mod:`chelsea_core.stream`, offline WAV conversion in
:mod:`chelsea_core.wav`, and the asyncio adapter in
:mod:`chelsea_core.async_adapter`.

Requirements: the platform ``libchelsea`` shared library (and its
ONNX Runtime companion, found next to it via
``$ORIGIN``/``@loader_path``/the Windows DLL search path when staged
together) loadable via the ``CHELSEA_LIB`` environment variable, the
bundled ``chelsea_core/_native/`` directory of a platform wheel, the
staged prebuild for this host platform next to this source tree
(``prebuilds/<platform>-<arch>[-glibc]/``), or the default loader
search path. See ``docs/distribution.md`` for the platform matrix.
No third-party packages are required; sequences of floats are accepted
and converted via ``array('f')`` semantics (exact IEEE-754 binary32
rounding, ``-0.0`` preserved).

Example
-------
    from chelsea_core import ChelseaAudio, synthetic_embedding

    emb = synthetic_embedding()          # 256 finite floats, dim 0 = 1
    eng = ChelseaAudio("path/to/models", emb)
    out = eng.process([0.0] * 960)       # 960 mono samples @ 48 kHz
    tail = eng.finish()                  # drain (1.2 s zero padding)
    eng.register_embedding("alt", emb)
    eng.select_embedding("alt")
    eng.close()
"""

from __future__ import annotations

import ctypes
import math
import os
import platform
import sys
from pathlib import Path
from typing import Sequence

# Error codes mirror CHELSEA_ERR_* in chelsea.h (ABI v1).
CHELSEA_OK = 0
CHELSEA_ERR_INVALID_ARGUMENT = -1
CHELSEA_ERR_INVALID_STATE = -2
CHELSEA_ERR_NOT_FOUND = -3
CHELSEA_ERR_ALREADY_EXISTS = -4
CHELSEA_ERR_INTERNAL = -5

_ERROR_NAMES = {
    CHELSEA_ERR_INVALID_ARGUMENT: "invalid argument",
    CHELSEA_ERR_INVALID_STATE: "invalid state",
    CHELSEA_ERR_NOT_FOUND: "not found",
    CHELSEA_ERR_ALREADY_EXISTS: "already exists",
    CHELSEA_ERR_INTERNAL: "internal error",
}

#: Samples per ``process()`` frame: exactly 960 mono samples at 48 kHz
#: (20 ms). Mirrors ``FRAME_SAMPLES`` in the Node binding.
FRAME_SAMPLES = 960

#: Engine/output sample rate (Hz). The pipeline is 48 kHz mono throughout.
SAMPLE_RATE = 48000

__all__ = [
    "CHELSEA_OK",
    "CHELSEA_ERR_INVALID_ARGUMENT",
    "CHELSEA_ERR_INVALID_STATE",
    "CHELSEA_ERR_NOT_FOUND",
    "CHELSEA_ERR_ALREADY_EXISTS",
    "CHELSEA_ERR_INTERNAL",
    "FRAME_SAMPLES",
    "SAMPLE_RATE",
    "ChelseaError",
    "ChelseaAudio",
    "synthetic_embedding",
    "get_embedding_dim",
    "get_abi_version",
]


class ChelseaError(RuntimeError):
    """Raised when a Chelsea call fails; carries the numeric ``code``.

    ``code`` mirrors ``CHELSEA_ERR_*`` in the C ABI (-1 invalid
    argument, -2 invalid state, -3 not found, -4 already exists,
    -5 internal). ``error_name`` is the short human-readable label,
    matching ``errorName`` in the Node binding. Python-side validation
    (wrong frame size, non-finite samples, closed handle, bad options)
    uses the same numeric codes as the Node binding.
    """

    def __init__(self, code: int, message: str = "", *, cause: object = None):
        self.code = code
        name = _ERROR_NAMES.get(code, "error")
        self.error_name = name
        if cause is not None:
            self.__cause__ = cause  # type: ignore[assignment]
        super().__init__(
            f"Chelsea {name} ({code}): {message}"
            if message
            else f"Chelsea {name} ({code})"
        )


def _platform_tag() -> str:
    """Node-style ``<platform>-<arch>`` tag for this host (phase 8).

    Mirrors the Node prebuild directory names: ``linux-x64``,
    ``linux-arm64``, ``darwin-arm64``, ``win32-x64``, ... Windows
    machine names (``AMD64``) and ``aarch64`` are normalised to the
    ``x64``/``arm64`` spellings used by Node's ``process.arch``.
    """
    machine = (platform.machine() or "").lower()
    arch = {
        "amd64": "x64",
        "x86_64": "x64",
        "arm64": "arm64",
        "aarch64": "arm64",
    }.get(machine, machine or "x64")
    if sys.platform.startswith("win"):
        plat = "win32"
    elif sys.platform == "darwin":
        plat = "darwin"
    elif sys.platform.startswith("linux"):
        plat = "linux"
    else:  # pragma: no cover - other sys.platform values
        plat = sys.platform
    return f"{plat}-{arch}"


def _library_filenames() -> list[str]:
    """``libchelsea`` filenames for this platform, most specific first."""
    if sys.platform.startswith("win"):
        return ["chelsea.dll"]
    if sys.platform == "darwin":
        return ["libchelsea.dylib"]
    return ["libchelsea.so.2", "libchelsea.so"]


def _candidate_libraries() -> list[str]:
    """Ordered ``libchelsea`` search list (phase 8, platform-aware).

    1. ``$CHELSEA_LIB`` (explicit; tried first, failures are reported).
    2. Bundled platform-wheel directory ``chelsea_core/_native/``.
    3. Package directory itself.
    4. Source-tree ``prebuilds/<tag>-glibc`` (Linux), ``prebuilds/<tag>``
       for this host platform, then the legacy Linux x64 glibc layout.
       Only directories matching this host are ever considered, so a
       multi-platform staging tree is safe.
    5. Loader search-path names for this platform.
    """
    candidates: list[str] = []
    seen: set[str] = set()

    def push(p: str) -> None:
        if p and p not in seen:
            seen.add(p)
            candidates.append(p)

    env = os.environ.get("CHELSEA_LIB")
    if env:
        push(env)
    here = Path(__file__).resolve()
    names = _library_filenames()
    for name in names:
        push(str(here.parent / "_native" / name))
    for name in names:
        push(str(here.parent / name))
    tag = _platform_tag()
    prebuild_dirs: list[str] = []
    if tag.startswith("linux-"):
        prebuild_dirs.append(f"{tag}-glibc")
        prebuild_dirs.append(f"{tag}-musl")
    prebuild_dirs.append(tag)
    for anchor in here.parents:
        for dirname in prebuild_dirs:
            for name in names:
                cand = anchor / "prebuilds" / dirname / name
                if cand.is_file():
                    push(str(cand))
    candidates += names
    return candidates


def _prebuild_candidate() -> str | None:
    """First existing staged/bundled candidate for this host, if any."""
    for cand in _candidate_libraries():
        if os.path.isfile(cand):
            return cand
    return None


def _load_library() -> ctypes.CDLL:
    """Load libchelsea via ``CHELSEA_LIB``, bundled/staged prebuilds, or defaults."""
    candidates = _candidate_libraries()
    last_err: OSError | None = None
    dll_dirs = []
    for cand in candidates:
        try:
            if sys.platform.startswith("win") and os.path.isfile(cand):
                # Windows: dependent DLLs (onnxruntime.dll)
                # sitting next to chelsea.dll must be findable — register
                # that directory for the process load search.
                dll_dirs.append(os.add_dll_directory(os.path.dirname(os.path.abspath(cand))))
            return ctypes.CDLL(cand)
        except OSError as exc:  # pragma: no cover - exercised by host tests
            last_err = exc
    for handle in dll_dirs:
        try:
            handle.close()
        except OSError:
            pass
    raise RuntimeError(
        f"Cannot load libchelsea ({_platform_tag()}; set CHELSEA_LIB): tried "
        f"{', '.join(candidates)}: {last_err}"
    ) from last_err


def _float_array(values: Sequence[float], expected: int | None = None, what: str = "values") -> ctypes.Array:
    """Copy a float sequence into a C ``float`` array, validating first.

    Rejects ``str``/``bytes``-like input and non-finite samples with
    ``CHELSEA_ERR_INVALID_ARGUMENT`` naming the first bad index, and
    enforces the exact ``expected`` length when given. Mirrors the
    Node binding's ``assertFloat32Array`` messages/codes. ``-0.0`` is
    preserved (binary32 conversion through ctypes keeps the sign bit).
    """
    if isinstance(values, (str, bytes, bytearray)):
        raise ChelseaError(
            CHELSEA_ERR_INVALID_ARGUMENT,
            f"{what} must be a sequence of floats (got {type(values).__name__})",
        )
    try:
        vals = list(values)
    except TypeError as exc:
        raise ChelseaError(
            CHELSEA_ERR_INVALID_ARGUMENT,
            f"{what} must be a sequence of floats (got {type(values).__name__})",
        ) from exc
    if expected is not None and len(vals) != expected:
        raise ChelseaError(
            CHELSEA_ERR_INVALID_ARGUMENT,
            f"Expected {expected} floats, got {len(vals)}",
        )
    for i, v in enumerate(vals):
        try:
            fv = float(v)
        except (TypeError, ValueError, OverflowError) as exc:
            raise ChelseaError(
                CHELSEA_ERR_INVALID_ARGUMENT,
                f"{what} must contain only finite values (index {i} is {v!r})",
            ) from exc
        if not math.isfinite(fv):
            raise ChelseaError(
                CHELSEA_ERR_INVALID_ARGUMENT,
                f"{what} must contain only finite values (index {i} is {fv})",
            )
    if not vals:
        return (ctypes.c_float * 1)(0.0)
    return (ctypes.c_float * len(vals))(*vals)


def synthetic_embedding(dim: int = 256) -> list[float]:
    """Deterministic synthetic embedding (index 0 = 1.0, rest 0.0)."""
    vals = [0.0] * dim
    if dim:
        vals[0] = 1.0
    return vals


def get_embedding_dim(lib: ctypes.CDLL | None = None) -> int:
    """Embedding dimension reported by libchelsea (256 for current models)."""
    lib = lib or _load_library()
    lib.chelsea_embedding_dim.restype = ctypes.c_size_t
    lib.chelsea_embedding_dim.argtypes = []
    return int(lib.chelsea_embedding_dim())


def get_abi_version(lib: ctypes.CDLL | None = None) -> int:
    """Packed ABI version ``(major << 16) | (minor << 8) | patch`` (fallback 0x10000)."""
    lib = lib or _load_library()
    fn = getattr(lib, "chelsea_abi_version", None)
    if fn is None:  # older addon without the export: ABI 1.0.0 packed.
        return 0x10000
    fn.restype = ctypes.c_uint32
    fn.argtypes = []
    return int(fn())


class ChelseaAudio:
    """48 kHz pipeline handle (``chelsea_audio_*`` ABI, synchronous).

    Instances are context managers; ``close()`` is idempotent. A
    handle must be used from one thread at a time (see
    ``chelsea_audio.h``); use :class:`chelsea_core.async_adapter.AsyncChelseaHandle`
    to drive a handle from asyncio code. ``process()`` accepts exactly
    960 finite mono samples; ``finish()`` drains with 1.2 s of zero
    padding (a second call returns ``[]``); call ``reset()`` before
    reuse after finishing. Outputs are copied out of the native
    borrowed buffer before returning, so they stay valid across later
    calls on the handle (copy cost is C-speed via ``array``).

    Example
    -------
    >>> with ChelseaAudio("path/to/models", synthetic_embedding()) as eng:  # doctest: +SKIP
    ...     out = eng.process([0.0] * 960)
    ...     tail = eng.finish()
    """

    def __init__(self, models: str | os.PathLike, target: Sequence[float], lib: ctypes.CDLL | None = None):
        self._lib = lib or _load_library()
        self._closed = False
        self.handle: int | None = None
        self._setup_signatures()
        self.handle = self._create(str(models), target)

    # -- setup -------------------------------------------------------------
    def _setup_signatures(self) -> None:
        lib = self._lib
        lib.chelsea_embedding_dim.restype = ctypes.c_size_t
        lib.chelsea_embedding_dim.argtypes = []
        lib.chelsea_audio_create.restype = ctypes.c_void_p
        lib.chelsea_audio_create.argtypes = [ctypes.c_char_p, ctypes.c_void_p]
        lib.chelsea_audio_destroy.restype = None
        lib.chelsea_audio_destroy.argtypes = [ctypes.c_void_p]
        lib.chelsea_audio_error.restype = ctypes.c_char_p
        lib.chelsea_audio_error.argtypes = []
        lib.chelsea_audio_reset.restype = ctypes.c_int
        lib.chelsea_audio_reset.argtypes = [ctypes.c_void_p]
        lib.chelsea_audio_configure.restype = ctypes.c_int
        lib.chelsea_audio_configure.argtypes = [
            ctypes.c_void_p, ctypes.c_int, ctypes.c_int, ctypes.c_int,
            ctypes.c_double, ctypes.c_int, ctypes.c_int, ctypes.c_int,
            ctypes.c_float, ctypes.c_float,
        ]
        lib.chelsea_audio_adaptive.restype = ctypes.c_int
        lib.chelsea_audio_adaptive.argtypes = [ctypes.c_void_p, ctypes.c_char_p]
        lib.chelsea_audio_target.restype = ctypes.c_int
        lib.chelsea_audio_target.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
        lib.chelsea_audio_process.restype = ctypes.c_int
        lib.chelsea_audio_process.argtypes = [
            ctypes.c_void_p, ctypes.c_void_p, ctypes.c_size_t,
            ctypes.POINTER(ctypes.c_void_p), ctypes.POINTER(ctypes.c_size_t),
        ]
        lib.chelsea_audio_finish.restype = ctypes.c_int
        lib.chelsea_audio_finish.argtypes = [
            ctypes.c_void_p,
            ctypes.POINTER(ctypes.c_void_p), ctypes.POINTER(ctypes.c_size_t),
        ]
        lib.chelsea_audio_embedding_register.restype = ctypes.c_int
        lib.chelsea_audio_embedding_register.argtypes = [
            ctypes.c_void_p, ctypes.c_char_p, ctypes.c_void_p,
            ctypes.c_size_t, ctypes.c_int,
        ]
        lib.chelsea_audio_embedding_exists.restype = ctypes.c_int
        lib.chelsea_audio_embedding_exists.argtypes = [ctypes.c_void_p, ctypes.c_char_p]
        lib.chelsea_audio_embedding_count.restype = ctypes.c_int
        lib.chelsea_audio_embedding_count.argtypes = [ctypes.c_void_p]
        lib.chelsea_audio_embedding_list.restype = ctypes.c_int
        lib.chelsea_audio_embedding_list.argtypes = [
            ctypes.c_void_p, ctypes.c_char_p, ctypes.c_size_t,
            ctypes.POINTER(ctypes.c_size_t),
        ]
        lib.chelsea_audio_embedding_get.restype = ctypes.c_int
        lib.chelsea_audio_embedding_get.argtypes = [
            ctypes.c_void_p, ctypes.c_char_p, ctypes.c_void_p, ctypes.c_size_t,
        ]
        lib.chelsea_audio_embedding_selected.restype = ctypes.c_int
        lib.chelsea_audio_embedding_selected.argtypes = [
            ctypes.c_void_p, ctypes.c_char_p, ctypes.c_size_t,
            ctypes.POINTER(ctypes.c_size_t),
        ]
        lib.chelsea_audio_embedding_remove.restype = ctypes.c_int
        lib.chelsea_audio_embedding_remove.argtypes = [ctypes.c_void_p, ctypes.c_char_p]
        lib.chelsea_audio_embedding_select.restype = ctypes.c_int
        lib.chelsea_audio_embedding_select.argtypes = [ctypes.c_void_p, ctypes.c_char_p]
        # Phase 7: file-based registration (chelsea_audio_embedding_register_file).
        # Older libraries without the additive ABI 1.1 symbol fail loudly
        # in register_embedding_file instead of at handle setup.
        _reg_file = getattr(lib, "chelsea_audio_embedding_register_file", None)
        if _reg_file is not None:
            _reg_file.restype = ctypes.c_int
            _reg_file.argtypes = [
                ctypes.c_void_p, ctypes.c_char_p, ctypes.c_char_p,
                ctypes.c_char_p, ctypes.c_int,
            ]
        # Phase 9: built-in registration (chelsea_audio_embedding_register_builtin,
        # ABI 1.2); same older-library policy as above.
        _reg_builtin = getattr(lib, "chelsea_audio_embedding_register_builtin", None)
        if _reg_builtin is not None:
            _reg_builtin.restype = ctypes.c_int
            _reg_builtin.argtypes = [
                ctypes.c_void_p, ctypes.c_char_p, ctypes.c_int,
            ]

    # -- helpers -----------------------------------------------------------
    def _error(self) -> str:
        raw = self._lib.chelsea_audio_error()
        return raw.decode("utf-8", "replace") if raw else ""

    def _check(self, code: int) -> None:
        if code != CHELSEA_OK:
            raise ChelseaError(code, self._error())

    def _ensure_open(self) -> None:
        if self._closed or not self.handle:
            raise ChelseaError(CHELSEA_ERR_INVALID_STATE, "Closed ChelseaAudio handle")

    def _create(self, models: str, target: Sequence[float]) -> int:
        if not models:
            raise ChelseaError(
                CHELSEA_ERR_INVALID_ARGUMENT, "Models path must be a non-empty string"
            )
        dim = int(self._lib.chelsea_embedding_dim())
        arr = _float_array(target, dim, "Target embedding")
        handle = self._lib.chelsea_audio_create(models.encode("utf-8"), arr)
        if not handle:
            raise ChelseaError(CHELSEA_ERR_INTERNAL, self._error() or "chelsea_audio_create failed")
        return handle

    @property
    def closed(self) -> bool:
        """True once ``close()`` has begun; later calls raise INVALID_STATE."""
        return self._closed

    def embedding_dim(self) -> int:
        """Expected speaker-embedding dimension (256 for current models)."""
        return int(self._lib.chelsea_embedding_dim())

    def abi_version(self) -> int:
        """Packed native ABI version, falling back to 1.0.0 (0x10000)."""
        return get_abi_version(self._lib)

    # -- lifecycle ---------------------------------------------------------
    def close(self) -> None:
        """Release the native handle exactly once. Idempotent."""
        if not self._closed:
            self._closed = True
            if self.handle:
                self._lib.chelsea_audio_destroy(self.handle)
                self.handle = None

    def __enter__(self) -> "ChelseaAudio":
        return self

    def __exit__(self, *exc) -> None:
        self.close()

    def __del__(self):  # best effort; explicit close() is preferred
        try:
            self.close()
        except Exception:
            pass

    # -- processing --------------------------------------------------------
    def reset(self) -> None:
        """Reset all streaming/filter state and clear the finished flag."""
        self._ensure_open()
        self._check(self._lib.chelsea_audio_reset(self.handle))

    def configure(
        self, steps: int = 2, past: int = 8, future: int = 4, pitch: float = 0.0,
        pre: bool = True, post: bool = True, vc: bool = True,
        pre_strength: float = 1.0, post_strength: float = 1.0,
    ) -> None:
        """Reconfigure steps/past/future/pitch and stages; resets streaming state."""
        self._ensure_open()
        self._check(self._lib.chelsea_audio_configure(
            self.handle, steps, past, future, float(pitch),
            1 if pre else 0, 1 if post else 0, 1 if vc else 0,
            float(pre_strength), float(post_strength),
        ))

    def adaptive(self, model: str | None) -> None:
        """Enable adaptive pitch with a CREPE model path, or disable with None/''."""
        self._ensure_open()
        self._check(self._lib.chelsea_audio_adaptive(
            self.handle, model.encode("utf-8") if model else None))

    def set_target(self, target: Sequence[float]) -> None:
        """Load a direct target embedding (exact dim, finite) and reset."""
        self._ensure_open()
        arr = _float_array(target, self.embedding_dim(), "Target embedding")
        self._check(self._lib.chelsea_audio_target(self.handle, arr))

    def process(self, samples: Sequence[float]) -> list[float]:
        """Process exactly 960 mono float samples at 48 kHz.

        Accepts any finite float sequence (``list``, ``tuple``,
        ``array('f')``, memoryview of floats). Returns a fresh
        ``list[float]`` copied out of the native borrowed buffer.
        Raises ``ChelseaError`` INVALID_ARGUMENT on a bad frame and
        INVALID_STATE after ``finish()``/``close()`` (call ``reset()``
        first). For arbitrary-size input prefer
        :func:`chelsea_core.stream.stream_samples`.
        """
        self._ensure_open()
        arr = _float_array(samples, FRAME_SAMPLES, "Audio frame")
        out_ptr = ctypes.c_void_p()
        out_n = ctypes.c_size_t(0)
        count = len(samples)  # type: ignore[arg-type]
        self._check(self._lib.chelsea_audio_process(
            self.handle, arr, count, ctypes.byref(out_ptr), ctypes.byref(out_n)))
        if not out_ptr.value or out_n.value == 0:
            return []
        src = ctypes.cast(out_ptr, ctypes.POINTER(ctypes.c_float))
        return [src[i] for i in range(out_n.value)]

    def finish(self) -> list[float]:
        """Drain with 1.2 s of zero padding. A second call returns ``[]``."""
        self._ensure_open()
        out_ptr = ctypes.c_void_p()
        out_n = ctypes.c_size_t(0)
        self._check(self._lib.chelsea_audio_finish(
            self.handle, ctypes.byref(out_ptr), ctypes.byref(out_n)))
        if not out_ptr.value or out_n.value == 0:
            return []
        src = ctypes.cast(out_ptr, ctypes.POINTER(ctypes.c_float))
        return [src[i] for i in range(out_n.value)]

    # -- embedding registry ------------------------------------------------
    def register_embedding(self, name: str, values: Sequence[float], overwrite: bool = False) -> None:
        """Copy an embedding into the registry (finite + exact dim required)."""
        self._ensure_open()
        dim = self.embedding_dim()
        arr = _float_array(values, dim, "Embedding")
        self._check(self._lib.chelsea_audio_embedding_register(
            self.handle, name.encode("utf-8"), arr, dim, 1 if overwrite else 0))

    def embedding_exists(self, name: str) -> bool:
        """Return True when ``name`` is registered."""
        self._ensure_open()
        if not name:
            raise ChelseaError(
                CHELSEA_ERR_INVALID_ARGUMENT, "Embedding name must be a non-empty string"
            )
        rc = self._lib.chelsea_audio_embedding_exists(self.handle, name.encode("utf-8"))
        if rc < 0:
            raise ChelseaError(rc, self._error())
        return rc != 0

    def embedding_count(self) -> int:
        """Number of embeddings currently in the registry."""
        self._ensure_open()
        rc = self._lib.chelsea_audio_embedding_count(self.handle)
        if rc < 0:
            raise ChelseaError(rc, self._error())
        return rc

    def _string_query(self, fn) -> str:
        required = ctypes.c_size_t(0)
        self._check(fn(self.handle, None, 0, ctypes.byref(required)))
        if required.value <= 1:
            return ""
        buf = ctypes.create_string_buffer(required.value)
        required2 = ctypes.c_size_t(0)
        self._check(fn(self.handle, buf, required.value, ctypes.byref(required2)))
        return buf.value.decode("utf-8", "replace")

    def embedding_list(self) -> list[str]:
        """Registered embedding names, sorted."""
        self._ensure_open()
        text = self._string_query(self._lib.chelsea_audio_embedding_list)
        return text.split("\n") if text else []

    def get_embedding(self, name: str) -> list[float]:
        """Copy of the registered embedding; NOT_FOUND for unknown names."""
        self._ensure_open()
        dim = self.embedding_dim()
        arr = (ctypes.c_float * dim)()
        self._check(self._lib.chelsea_audio_embedding_get(
            self.handle, name.encode("utf-8"), arr, dim))
        return [arr[i] for i in range(dim)]

    def selected_embedding(self) -> str:
        """Currently selected registry name ('' when a direct target is loaded)."""
        self._ensure_open()
        return self._string_query(self._lib.chelsea_audio_embedding_selected)

    def remove_embedding(self, name: str) -> None:
        """Remove a registration; rejected for the selected embedding."""
        self._ensure_open()
        self._check(self._lib.chelsea_audio_embedding_remove(
            self.handle, name.encode("utf-8")))

    def select_embedding(self, name: str) -> None:
        """Copy a registered embedding into the engine and reset."""
        self._ensure_open()
        self._check(self._lib.chelsea_audio_embedding_select(
            self.handle, name.encode("utf-8")))

    def register_embedding_file(
        self,
        name: str,
        path: str | os.PathLike,
        sha256: str | None = None,
        overwrite: bool = False,
    ) -> None:
        """Load an embedding file and register it under ``name``.

        The shared C++ core loader validates the file from disk
        (raw ``.f32`` f32le or restricted ``.npy``, exact dimension,
        finite values, optional 64-hex ``sha256`` pin) — see
        ``docs/embeddings.md``. ``name`` must be a catalog-style id
        (``[a-z0-9][a-z0-9._-]{0,63}``). Failures never mutate the
        registry. For the seven bundled built-ins see
        ``register_builtin_embedding``.
        """
        self._ensure_open()
        if not name:
            raise ChelseaError(
                CHELSEA_ERR_INVALID_ARGUMENT,
                "Embedding name must be a non-empty string",
            )
        fn = getattr(self._lib, "chelsea_audio_embedding_register_file", None)
        if fn is None:
            raise ChelseaError(
                CHELSEA_ERR_INTERNAL,
                "libchelsea predates ABI 1.1 (no chelsea_audio_embedding_register_file); "
                "rebuild libchelsea or use register_embedding with load_embedding_file()",
            )
        self._check(fn(
            self.handle,
            str(name).encode("utf-8"),
            str(path).encode("utf-8"),
            sha256.encode("ascii") if sha256 else None,
            1 if overwrite else 0,
        ))

    def register_builtin_embedding(
        self,
        emb_id: str,
        overwrite: bool = False,
    ) -> None:
        """Register a built-in embedding under its own id (phase 9).

        ``emb_id`` must be one of the seven allowlisted built-ins
        (see ``chelsea_core.embeddings.list_builtin_embeddings``);
        the shared C++ core validates the embedded copy (dimension,
        finiteness, SHA-256 pin). Unknown ids raise NOT_FOUND and
        never mutate the registry. See ``docs/embeddings.md``.
        """
        self._ensure_open()
        if not emb_id:
            raise ChelseaError(
                CHELSEA_ERR_INVALID_ARGUMENT,
                "Built-in embedding id must be a non-empty string",
            )
        fn = getattr(self._lib, "chelsea_audio_embedding_register_builtin", None)
        if fn is None:
            raise ChelseaError(
                CHELSEA_ERR_INTERNAL,
                "libchelsea predates ABI 1.2 (no chelsea_audio_embedding_register_builtin); "
                "rebuild libchelsea or use load_builtin_embedding() + register_embedding()",
            )
        self._check(fn(
            self.handle,
            str(emb_id).encode("utf-8"),
            1 if overwrite else 0,
        ))
