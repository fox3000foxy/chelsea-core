# Chelsea Core

Chelsea Core is a native voice conversion engine based on MeanVC2, designed to be integrated into other applications. It was originally developed for [Voracle](https://github.com/fox3000foxy/Voracle) before its transition to Beatrice v2.

The engine is written in C++ and exposes a C API with Node.js, Python and Kotlin bindings.

## Features

- Streaming and offline voice conversion at 48 kHz
- MeanVC2 inference with the FreeV vocoder and ONNX Runtime
- Pitch shifting with Signalsmith Stretch
- Noise suppression with RNNoise
- Seven built-in voices and support for custom MeanVC2 embeddings
- Synchronous and asynchronous APIs
- Web Streams support in Node.js
- Automatic model and native-prebuild downloads with offline caching in Node.js (one universal npm package, no install scripts)

## Installation

```sh
npm install chelsea-core
```

Version 0.1.2 is a universal release for Node.js 18 or later: there is exactly one npm package, `chelsea-core`, for every supported host. The tarball contains only the JavaScript loader, the pinned model and native catalogs, and license texts. It has no install scripts and never compiles anything on install.

On first use, the package downloads the model weights and the native prebuild for your platform from the dedicated GitHub releases (`models-v1` and `native-v1`), verifies their SHA-256 checksums, and stores them in the per-user cache (`~/.cache/chelsea-core/`). Later runs reuse the cache offline. Supported prebuilds:

| Platform | Native tag |
| --- | --- |
| Linux x64 (glibc) | `linux-x64-glibc` |
| Linux arm64 (glibc) | `linux-arm64-glibc` |
| macOS arm64 | `darwin-arm64` |
| Windows x64 | `win32-x64` |
| Windows arm64 | `win32-arm64` |

Unsupported hosts (for example macOS x64 or Linux musl) get a clear error naming the supported tags and must build the addon from source and pass it via `options.addon` / `$CHELSEA_ADDON`, as described below. See [native distribution](docs/distribution.md) for the verification status of each target.

## Usage

### Convert a WAV file

```js
import fs from 'node:fs/promises';
import chelsea from 'chelsea-core';
const { Chelsea, convertWav, loadBuiltinEmbedding } = chelsea;

const engine = await Chelsea.create(loadBuiltinEmbedding('skye').values);

try {
    await engine.configure({ pitch: 7 });
    const { wav, stats } = await convertWav(engine, await fs.readFile('input.wav'));
    await fs.writeFile('output.wav', wav);
    console.log(`RTF: ${stats.rtf}`);
} finally {
    await engine.close();
}
```

### Streaming

```js
import chelsea from 'chelsea-core';
const { Chelsea, createChelseaTransformStream, loadBuiltinEmbedding } = chelsea;

const engine = await Chelsea.create(loadBuiltinEmbedding('skye').values);

try {
    await inputStream
        .pipeThrough(createChelseaTransformStream(engine))
        .pipeTo(outputStream);
} finally {
    await engine.close();
}
```

The streams accept and produce mono Float32Array chunks at 48 kHz. Input chunks can have any size. The adapter handles framing, backpressure and the final inference tail. For raw little-endian float32 byte streams, use `createChelseaPcmTransformStream` instead.

### Synchronous API

```js
const { ChelseaSync, loadBuiltinEmbedding } = require('chelsea-core');

const engine = new ChelseaSync(loadBuiltinEmbedding('skye').values);

try {
    const output = engine.process(new Float32Array(960));
    const tail = engine.finish();
} finally {
    engine.close();
}
```

The low-level API processes 960 mono samples per call (20 ms at 48 kHz). Output length can vary due to model lookahead and buffering. Call `finish()` at the end of a stream to drain the remaining audio.

## Voices

| Voice | ID |
| --- | --- |
| Axel | `axel` |
| Harper | `harper` |
| Justus | `justus` |
| Quinn | `quinn` |
| Sebastien | `sebastien` |
| Skye | `skye` |
| Solara | `solara` |

Use `listBuiltinEmbeddings()` to enumerate the available voices. Custom voices use 256-dimensional MeanVC2 embeddings. See [embedding catalogs](docs/embeddings.md) for the file format and registry API.

## Models

The npm package does not include ONNX weights or native binaries. On first use, Chelsea downloads the five required models from the [models-v1 release](https://github.com/fox3000foxy/chelsea-core/releases/tag/models-v1) and the native prebuild for your platform from the [native-v1 release](https://github.com/fox3000foxy/chelsea-core/releases/tag/native-v1), verifies their SHA-256 checksums, and stores them in `~/.cache/chelsea-core/models-v1/` and `~/.cache/chelsea-core/native-v1/<tag>/` (or under `$XDG_CACHE_HOME`). Subsequent runs can work offline. An explicit addon path (`options.addon` / `$CHELSEA_ADDON`) always wins over the downloaded prebuild and is used exactly as given.

To use an existing model directory:

```js
const engine = await Chelsea.create('/path/to/models', target);
```

The directory must contain `fbank.onnx`, `asr.onnx`, `gtm.onnx`, `dit.onnx` and `freev.onnx`. Explicit model paths are not downloaded or checksum-verified automatically.

| Environment variable | Purpose |
| --- | --- |
| `CHELSEA_MODELS` | Custom model directory |
| `CHELSEA_CACHE_DIR` | Override the cache directory |
| `CHELSEA_MODELS_BASE_URL` | Override the model download URL |
| `CHELSEA_DOWNLOAD_MODELS=0` | Disable automatic model downloads |
| `CHELSEA_NATIVE_BASE_URL` | Override the native prebuild download URL |
| `CHELSEA_DOWNLOAD_NATIVE=0` | Disable automatic native prebuild downloads |
| `CHELSEA_ADDON` | Explicit `chelsea_node.node` path (bypasses the downloaded prebuild) |
| `CHELSEA_MODELS_SILENT=1` | Disable download progress |

## Other bindings

All bindings use the same native engine and C ABI.

- [C API](engine/include/chelsea_audio.h) and [C example](engine/examples/sdk_smoke.c)
- [Python](python/README.md): ctypes bindings, streaming, asyncio and WAV conversion
- [Kotlin](engine/kotlin/): JNI bindings for JVM applications; Android packaging is still experimental

Python and Kotlin currently require an explicit model directory. The Python package is not published on PyPI.

## Building from source

Requires CMake, a C++ compiler and the native dependencies. Node.js headers are required for the Node binding, and a JDK is required for JNI.

```sh
bash scripts/fetch-deps.sh
cmake -S engine -B build -DCMAKE_BUILD_TYPE=Release \
    -DCHELSEA_BUILD_NODE=ON \
    -DCHELSEA_BUILD_CLI=OFF
cmake --build build --parallel
```

See [native distribution](docs/distribution.md) for supported targets, dependency versions, staging instructions and known limitations.

## Documentation

- [Embedding catalogs](docs/embeddings.md)
- [Native builds and distribution](docs/distribution.md)
- [Model provenance](docs/model-audit.md)
- [Model licenses](models/LICENSES.md)
- [TypeScript API](index.d.ts)

## License

Chelsea Core is licensed under the [MIT License](LICENSE). Third-party dependencies and model weights retain their respective licenses. See [third-party notices](THIRD_PARTY_NOTICES.md) and [credits](CREDITS.md).
