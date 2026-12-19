"""Chelsea Core -- Python binding (phase 6).

Thin wrapper over the stable ``chelsea_audio_*`` C ABI v1 via ctypes.
No inference is duplicated in Python; the native library does all
DSP/ONNX work. This package is the Python equivalent of the Node
``chelsea-core`` package's phase-3 + phase-5 surface:

- Synchronous handle: :class:`ChelseaAudio` (960-sample frames,
  embedding registry, context manager, idempotent ``close()``).
- Synchronous streaming: :class:`FrameProcessor`,
  :class:`PcmFrameProcessor`, :func:`stream_samples`,
  :func:`stream_pcm` (arbitrary chunk buffering, f32le PCM,
  pull-based bounded memory, cancel without closing the handle).
- Asyncio adapter: :class:`AsyncChelseaHandle`,
  :class:`AsyncFrameProcessor`, :class:`AsyncPcmFrameProcessor`,
  :func:`astream_samples`, :func:`astream_pcm`.
- Offline WAV: :func:`decode_wav`, :func:`encode_wav`,
  :func:`convert_wav`, :func:`convert_wav_async` (PCM 8/16/24/32 and
  float 32/64 input, mono/stereo-averaged, 8-192 kHz linear-resampled
  to 48 kHz; ``pcm16``/``float32`` 48 kHz mono output).
- Optional embedding catalog (phase 7): :func:`parse_embedding_catalog`,
  :func:`load_embedding_file`, :func:`inspect_embedding_file`,
  :func:`load_embedding_catalog` (+ async variant) over user-supplied
  ``.f32``/``.npy`` files.
- Built-in embeddings (phase 9): :func:`list_builtin_embeddings`,
  :func:`load_builtin_embedding`, :func:`inspect_builtin_embedding`,
  :func:`load_builtin_catalog` (+ async variant) — the seven
  allowlisted MeanVC2 voices shipped with the package (see
  ``docs/embeddings.md`` "Built-in catalog").

All errors are :class:`ChelseaError` with a numeric ``code``
mirroring ``CHELSEA_ERR_*`` and an ``error_name`` label. No
third-party dependencies; ``libchelsea`` is loaded via
``$CHELSEA_LIB``, the staged Linux prebuild in this repo, or the
loader search path. No model weights are bundled; use
:func:`synthetic_embedding` only for tests/examples.

Example
-------
>>> from chelsea_core import ChelseaAudio, convert_wav, synthetic_embedding
>>> emb = synthetic_embedding()               # test-only embedding
>>> with ChelseaAudio("path/to/models", emb) as eng:  # doctest: +SKIP
...     result = convert_wav(eng, wav_bytes)
...     pathlib.Path("out.wav").write_bytes(result.wav)
"""

from ._core import (
    CHELSEA_ERR_ALREADY_EXISTS,
    CHELSEA_ERR_INTERNAL,
    CHELSEA_ERR_INVALID_ARGUMENT,
    CHELSEA_ERR_INVALID_STATE,
    CHELSEA_ERR_NOT_FOUND,
    CHELSEA_OK,
    FRAME_SAMPLES,
    SAMPLE_RATE,
    ChelseaAudio,
    ChelseaError,
    get_abi_version,
    get_embedding_dim,
    synthetic_embedding,
)
from .async_adapter import (
    AsyncChelseaHandle,
    AsyncFrameProcessor,
    AsyncPcmFrameProcessor,
    astream_pcm,
    astream_samples,
    convert_wav_async,
)
from .embeddings import (
    BUILTIN_EMBEDDING_IDS,
    BuiltinEmbeddingInfo,
    EmbeddingCatalog,
    EmbeddingCatalogEntry,
    EmbeddingFileInfo,
    LoadedBuiltinEmbedding,
    LoadedEmbedding,
    RegisteredEmbeddingSummary,
    inspect_builtin_embedding,
    inspect_embedding_file,
    list_builtin_embeddings,
    load_builtin_catalog,
    load_builtin_catalog_async,
    load_builtin_embedding,
    load_embedding_catalog,
    load_embedding_catalog_async,
    load_embedding_file,
    parse_embedding_catalog,
)
from .stream import (
    FinalFramePolicy,
    FrameProcessor,
    PcmFrameProcessor,
    SyncHandleLike,
    TransformOptions,
    decode_f32le,
    encode_f32le,
    normalize_transform_options,
    stream_pcm,
    stream_samples,
)
from .wav import (
    DEFAULT_PIPELINE_DEPTH,
    MAX_SAMPLE_RATE,
    MIN_SAMPLE_RATE,
    ConvertWavResult,
    ConvertWavStats,
    ConvertWavTimings,
    DecodedWav,
    convert_wav,
    decode_wav,
    encode_wav,
)

__version__ = "0.1.0"

__all__ = [
    "__version__",
    "CHELSEA_OK",
    "CHELSEA_ERR_INVALID_ARGUMENT",
    "CHELSEA_ERR_INVALID_STATE",
    "CHELSEA_ERR_NOT_FOUND",
    "CHELSEA_ERR_ALREADY_EXISTS",
    "CHELSEA_ERR_INTERNAL",
    "FRAME_SAMPLES",
    "SAMPLE_RATE",
    "MIN_SAMPLE_RATE",
    "MAX_SAMPLE_RATE",
    "DEFAULT_PIPELINE_DEPTH",
    "ChelseaError",
    "ChelseaAudio",
    "synthetic_embedding",
    "get_embedding_dim",
    "get_abi_version",
    "FrameProcessor",
    "PcmFrameProcessor",
    "stream_samples",
    "stream_pcm",
    "TransformOptions",
    "FinalFramePolicy",
    "SyncHandleLike",
    "normalize_transform_options",
    "encode_f32le",
    "decode_f32le",
    "AsyncChelseaHandle",
    "AsyncFrameProcessor",
    "AsyncPcmFrameProcessor",
    "astream_samples",
    "astream_pcm",
    "convert_wav_async",
    "DecodedWav",
    "ConvertWavTimings",
    "ConvertWavStats",
    "ConvertWavResult",
    "decode_wav",
    "encode_wav",
    "convert_wav",
    "EmbeddingCatalog",
    "EmbeddingCatalogEntry",
    "EmbeddingFileInfo",
    "LoadedEmbedding",
    "RegisteredEmbeddingSummary",
    "parse_embedding_catalog",
    "load_embedding_file",
    "inspect_embedding_file",
    "load_embedding_catalog",
    "load_embedding_catalog_async",
    "BUILTIN_EMBEDDING_IDS",
    "BuiltinEmbeddingInfo",
    "LoadedBuiltinEmbedding",
    "list_builtin_embeddings",
    "inspect_builtin_embedding",
    "load_builtin_embedding",
    "load_builtin_catalog",
    "load_builtin_catalog_async",
]
