"""Minimal Python (ctypes) binding for Chelsea Core.

Thin wrapper over the stable C ABI (chelsea_audio.h): no inference is
duplicated in Python. The embedding registry mirrors the C/Node/JNI APIs.

Requirements: ``libchelsea.so`` (and its ``libonnxruntime.so`` dependency)
loadable via ``CHELSEA_LIB`` or the default search path. No numpy is
required; sequences of floats are accepted and converted via ``array('f')``.

Example
-------
>>> from chelsea import ChelseaAudio, synthetic_embedding
>>> emb = synthetic_embedding()          # 256 finite floats, dim 0 = 1
>>> eng = ChelseaAudio("path/to/models", emb)
>>> out = eng.process([0.0] * 960)       # 960 mono samples @ 48 kHz
>>> tail = eng.finish()                  # drain (1.2 s zero padding)
>>> eng.register_embedding("alt", emb)
>>> eng.select_embedding("alt")
>>> eng.close()
"""

from __future__ import annotations

import ctypes
import os
from typing import Sequence

# Error codes mirror CHELSEA_ERR_* in chelsea.h.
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


class ChelseaError(RuntimeError):
    """Raised when a Chelsea C call fails; carries the numeric ``code``."""

    def __init__(self, code: int, message: str):
        self.code = code
        name = _ERROR_NAMES.get(code, "error")
        super().__init__(f"Chelsea {name} ({code}): {message}" if message else f"Chelsea {name} ({code})")


def _load_library() -> ctypes.CDLL:
    candidates = []
    env = os.environ.get("CHELSEA_LIB")
    if env:
        candidates.append(env)
    candidates += ["libchelsea.so", "libchelsea.so.2", "chelsea.dll", "libchelsea.dylib"]
    last_err = None
    for cand in candidates:
        try:
            return ctypes.CDLL(cand)
        except OSError as exc:  # pragma: no cover - exercised by host tests
            last_err = exc
    raise RuntimeError(f"Cannot load libchelsea (set CHELSEA_LIB): {last_err}") from last_err


def _float_array(values: Sequence[float], expected: int | None = None) -> ctypes.Array:
    vals = list(values)
    if expected is not None and len(vals) != expected:
        raise ChelseaError(
            CHELSEA_ERR_INVALID_ARGUMENT,
            f"Expected {expected} floats, got {len(vals)}",
        )
    arr = (ctypes.c_float * len(vals))(*vals) if vals else (ctypes.c_float * 1)(0.0)
    return arr


def synthetic_embedding(dim: int = 256) -> list[float]:
    """Deterministic synthetic embedding (index 0 = 1.0, rest 0.0).

    Only for tests/examples; never a real speaker embedding.
    """
    vals = [0.0] * dim
    if dim:
        vals[0] = 1.0
    return vals


class ChelseaAudio:
    """48 kHz pipeline handle (chelsea_audio_* ABI).

    Instances are context managers; ``close()`` is idempotent. A handle must
    be used from one thread at a time (see chelsea_audio.h).
    """

    def __init__(self, models: str, target: Sequence[float], lib: ctypes.CDLL | None = None):
        self._lib = lib or _load_library()
        self._closed = False
        self._setup_signatures()
        self.handle = self._create(models, target)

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
        dim = int(self._lib.chelsea_embedding_dim())
        arr = _float_array(target, dim)
        handle = self._lib.chelsea_audio_create(models.encode("utf-8"), arr)
        if not handle:
            raise ChelseaError(CHELSEA_ERR_INTERNAL, self._error() or "chelsea_audio_create failed")
        return handle

    def embedding_dim(self) -> int:
        return int(self._lib.chelsea_embedding_dim())

    # -- lifecycle ---------------------------------------------------------
    def close(self) -> None:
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
        self._ensure_open()
        self._check(self._lib.chelsea_audio_reset(self.handle))

    def configure(
        self, steps: int = 2, past: int = 8, future: int = 4, pitch: float = 0.0,
        pre: bool = True, post: bool = True, vc: bool = True,
        pre_strength: float = 1.0, post_strength: float = 1.0,
    ) -> None:
        self._ensure_open()
        self._check(self._lib.chelsea_audio_configure(
            self.handle, steps, past, future, float(pitch),
            1 if pre else 0, 1 if post else 0, 1 if vc else 0,
            float(pre_strength), float(post_strength),
        ))

    def adaptive(self, model: str | None) -> None:
        self._ensure_open()
        self._check(self._lib.chelsea_audio_adaptive(
            self.handle, model.encode("utf-8") if model else None))

    def set_target(self, target: Sequence[float]) -> None:
        self._ensure_open()
        arr = _float_array(target, self.embedding_dim())
        self._check(self._lib.chelsea_audio_target(self.handle, arr))

    def process(self, samples: Sequence[float]) -> list[float]:
        self._ensure_open()
        arr = _float_array(samples, 960)
        out_ptr = ctypes.c_void_p()
        out_n = ctypes.c_size_t(0)
        self._check(self._lib.chelsea_audio_process(
            self.handle, arr, len(samples), ctypes.byref(out_ptr), ctypes.byref(out_n)))
        if not out_ptr.value or out_n.value == 0:
            return []
        src = ctypes.cast(out_ptr, ctypes.POINTER(ctypes.c_float))
        return [src[i] for i in range(out_n.value)]

    def finish(self) -> list[float]:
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
        self._ensure_open()
        dim = self.embedding_dim()
        arr = _float_array(values, dim)
        self._check(self._lib.chelsea_audio_embedding_register(
            self.handle, name.encode("utf-8"), arr, dim, 1 if overwrite else 0))

    def embedding_exists(self, name: str) -> bool:
        self._ensure_open()
        rc = self._lib.chelsea_audio_embedding_exists(self.handle, name.encode("utf-8"))
        if rc < 0:
            raise ChelseaError(rc, self._error())
        return rc != 0

    def embedding_count(self) -> int:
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
        self._ensure_open()
        text = self._string_query(self._lib.chelsea_audio_embedding_list)
        return text.split("\n") if text else []

    def get_embedding(self, name: str) -> list[float]:
        self._ensure_open()
        dim = self.embedding_dim()
        arr = (ctypes.c_float * dim)()
        self._check(self._lib.chelsea_audio_embedding_get(
            self.handle, name.encode("utf-8"), arr, dim))
        return [arr[i] for i in range(dim)]

    def selected_embedding(self) -> str:
        self._ensure_open()
        return self._string_query(self._lib.chelsea_audio_embedding_selected)

    def remove_embedding(self, name: str) -> None:
        self._ensure_open()
        self._check(self._lib.chelsea_audio_embedding_remove(
            self.handle, name.encode("utf-8")))

    def select_embedding(self, name: str) -> None:
        self._ensure_open()
        self._check(self._lib.chelsea_audio_embedding_select(
            self.handle, name.encode("utf-8")))
