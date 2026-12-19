package chelsea

import java.io.File
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.security.MessageDigest

/**
 * Chelsea Core — optional embedding catalog/loader (Kotlin layer).
 *
 * Mirrors the shared format in `docs/embeddings.md`, the C++ core
 * loader (`engine/include/embedding_catalog.hpp`), the Node
 * `lib/embeddings.cjs` layer and the Python
 * `chelsea_core.embeddings` module. Custom catalog entries reference
 * user-supplied files only, must declare engine `"meanvc2"`
 * (Beatrice/Flamingo weights are a different embedding space and are
 * rejected), carry the exact expected dimension (256) with finite
 * values, and may pin the file SHA-256. Phase 9 additionally ships
 * seven allowlisted built-in embeddings embedded in the native
 * library (see [BUILTIN_EMBEDDINGS] below; Android apps may equally
 * stage the canonical `embeddings/builtins/` files as assets).
 *
 * JSON manifest parsing is deliberately left to the app layer
 * (Android provides `org.json`); this file validates entries and
 * loads files. [registerCatalogEntry] delegates the byte-level
 * validation to the native core via
 * [ChelseaAudio.registerEmbeddingFile] when a handle is present.
 *
 * Pure helpers ([loadEmbeddingFile], [inspectEmbeddingFile],
 * [validateCatalogEntry], [builtinEmbedding]) never touch the native
 * library, so they are unit-testable on any JVM without
 * `libchelsea_jni`. [loadBuiltinEmbedding] needs the native library.
 */

/** Default expected speaker-embedding dimension (current model pack). */
const val DEFAULT_EMBEDDING_DIM: Int = 256

/** Hard cap on one embedding file (`.f32` is 1024 bytes at dim 256). */
const val MAX_EMBEDDING_FILE_BYTES: Int = 1024 * 1024

private val ID_RE = Regex("[a-z0-9][a-z0-9._-]{0,63}")
private val SHA256_RE = Regex("[0-9a-f]{64}")

private fun invalid(message: String): ChelseaException =
    ChelseaException(ChelseaError.INVALID_ARGUMENT, message)

/** One catalog entry. [license]/[source] are provenance notes recorded by the catalog author. */
data class EmbeddingCatalogEntry(
    val id: String,
    val file: String,
    val sha256: String? = null,
    val dim: Int = DEFAULT_EMBEDDING_DIM,
    val engine: String = "meanvc2",
    val license: String? = null,
    val source: String? = null,
)

/** A loaded embedding file: values plus file facts. */
class LoadedEmbedding(
    val values: FloatArray,
    val dim: Int,
    val bytes: Int,
    val sha256: String,
)

/** File facts for one embedding file (values discarded). */
class EmbeddingFileInfo(
    val dim: Int,
    val bytes: Int,
    val sha256: String,
)

/**
 * Validate catalog-entry metadata (id/engine/dim/sha shape and bounded
 * provenance strings). Throws [ChelseaException] INVALID_ARGUMENT.
 */
fun validateCatalogEntry(entry: EmbeddingCatalogEntry, expectedDim: Int = DEFAULT_EMBEDDING_DIM) {
    if (entry.id.isEmpty() || entry.id.length > 64 || !ID_RE.matches(entry.id) || ".." in entry.id) {
        throw invalid(
            "Invalid catalog embedding id (expected [a-z0-9][a-z0-9._-]{0,63}, no '..'): '${entry.id}'",
        )
    }
    if (entry.engine != "meanvc2") {
        throw invalid(
            "Unsupported embedding engine '${entry.engine}' for catalog entry '${entry.id}': " +
                "Chelsea MeanVC2 catalogs require engine \"meanvc2\" " +
                "(Beatrice/Flamingo weights use a different embedding space)",
        )
    }
    if (entry.dim != expectedDim) {
        throw invalid(
            "Catalog entry '${entry.id}' dimension mismatch: got ${entry.dim}, expected $expectedDim",
        )
    }
    if (!entry.sha256.isNullOrEmpty() && !SHA256_RE.matches(entry.sha256)) {
        throw invalid(
            "Catalog entry '${entry.id}' sha256 must be empty or 64 lowercase hex characters",
        )
    }
    if (entry.file.isEmpty()) {
        throw invalid("Catalog entry '${entry.id}' file must be non-empty")
    }
    for ((field, value) in listOf("license" to entry.license, "source" to entry.source)) {
        if (value != null && (value.length > 512 || value.any { it.code < 0x20 || it.code == 0x7f })) {
            throw invalid(
                "Catalog entry '${entry.id}' $field must be at most 512 characters without control characters",
            )
        }
    }
}

private fun sha256Hex(bytes: ByteArray): String {
    val digest = MessageDigest.getInstance("SHA-256").digest(bytes)
    val sb = StringBuilder(64)
    for (b in digest) {
        val v = b.toInt() and 0xff
        sb.append("0123456789abcdef"[v ushr 4])
        sb.append("0123456789abcdef"[v and 0xf])
    }
    return sb.toString()
}

private fun parseNpy(bytes: ByteArray, fileForMessage: String): FloatArray {
    fun bad(why: String): Nothing = throw invalid("Invalid embedding .npy file $fileForMessage: $why")
    if (bytes.size < 10 || bytes[0] != 0x93.toByte() ||
        String(bytes, 1, 5, Charsets.ISO_8859_1) != "NUMPY"
    ) {
        bad("missing .npy magic")
    }
    val major = bytes[6].toInt() and 0xff
    val headerOff: Int
    val headerLen: Int
    when (major) {
        1 -> {
            headerLen = (bytes[8].toInt() and 0xff) or ((bytes[9].toInt() and 0xff) shl 8)
            headerOff = 10
        }
        2, 3 -> {
            if (bytes.size < 12) bad("truncated header")
            headerLen = (bytes[8].toInt() and 0xff) or
                ((bytes[9].toInt() and 0xff) shl 8) or
                ((bytes[10].toInt() and 0xff) shl 16) or
                ((bytes[11].toInt() and 0xff) shl 24)
            headerOff = 12
        }
        else -> bad("unsupported .npy version $major")
    }
    if (headerOff + headerLen > bytes.size) bad("header extends past end of file")
    val header = String(bytes, headerOff, headerLen, Charsets.ISO_8859_1)
    if (!header.contains("<f4") || header.contains("float32")) {
        bad("descr must be little-endian float32 ('<f4')")
    }
    val fa = header.indexOf("fortran_order")
    if (fa >= 0) {
        val colon = header.indexOf(':', fa)
        val start = if (colon >= 0) colon else fa
        var end = start + 1
        while (end < header.length && header[end] != ',' && header[end] != '}') end++
        if ("True" in header.substring(start, end)) bad("fortran_order arrays are not supported")
    }
    val sa = header.indexOf("shape")
    if (sa < 0) bad("missing shape")
    val open = header.indexOf('(', sa)
    val close = if (open >= 0) header.indexOf(')', open) else -1
    if (open < 0 || close < 0) bad("malformed shape")
    val parts = header.substring(open + 1, close).split(',').map { it.trim() }.filter { it.isNotEmpty() }
    val shape = parts.map { part ->
        if (!part.all { it.isDigit() }) bad("malformed shape entry")
        part.toInt()
    }
    if (!(shape.size == 1 || (shape.size == 2 && shape[0] == 1))) {
        bad("shape must be (dim,) or (1, dim)")
    }
    val total = shape.last()
    val dataOff = headerOff + headerLen
    if (bytes.size - dataOff != total * 4) {
        bad("data size does not match shape (expected ${total * 4} bytes, got ${bytes.size - dataOff})")
    }
    // Absolute getFloat indexes the backing array, so include dataOff.
    val buffer = ByteBuffer.wrap(bytes).order(ByteOrder.LITTLE_ENDIAN)
    val values = FloatArray(total)
    for (i in 0 until total) values[i] = buffer.getFloat(dataOff + i * 4)
    return values
}

/**
 * Load + validate one embedding file (`.f32` raw f32le or restricted
 * `.npy`): bounded read, exact dimension, finite values. Pure Kotlin;
 * does not load the native library.
 */
fun loadEmbeddingFile(file: File, expectedDim: Int = DEFAULT_EMBEDDING_DIM): LoadedEmbedding {
    if (!file.isFile) {
        throw invalid("Cannot open embedding file: ${file.absolutePath}")
    }
    if (file.length() > MAX_EMBEDDING_FILE_BYTES) {
        throw invalid(
            "Embedding file too large (${file.length()} bytes, max $MAX_EMBEDDING_FILE_BYTES): ${file.absolutePath}",
        )
    }
    val bytes = file.readBytes()
    val sha = sha256Hex(bytes)
    val values: FloatArray = when {
        file.name.endsWith(".npy") -> parseNpy(bytes, file.absolutePath)
        file.name.endsWith(".f32") -> {
            if (bytes.size % 4 != 0) {
                throw invalid(
                    "Invalid embedding .f32 file ${file.absolutePath}: size is not a multiple of 4 bytes",
                )
            }
            val buffer = ByteBuffer.wrap(bytes).order(ByteOrder.LITTLE_ENDIAN)
            FloatArray(bytes.size / 4) { buffer.getFloat(it * 4) }
        }
        else -> throw invalid(
            "Unsupported embedding file extension (expected .f32 or .npy): ${file.absolutePath}",
        )
    }
    if (values.size != expectedDim) {
        throw invalid(
            "Invalid embedding file ${file.absolutePath}: dimension mismatch (got ${values.size}, expected $expectedDim)",
        )
    }
    for (i in values.indices) {
        if (!values[i].isFinite()) {
            throw invalid(
                "Invalid embedding file ${file.absolutePath}: must contain only finite values (index $i is ${values[i]})",
            )
        }
    }
    return LoadedEmbedding(values, values.size, bytes.size, sha)
}

/** Inspect one embedding file (fully validated, values discarded). Pure Kotlin. */
fun inspectEmbeddingFile(file: File, expectedDim: Int = DEFAULT_EMBEDDING_DIM): EmbeddingFileInfo {
    val loaded = loadEmbeddingFile(file, expectedDim)
    return EmbeddingFileInfo(loaded.dim, loaded.bytes, loaded.sha256)
}

/**
 * Validate [entry], load its file (resolved against [baseDir] when
 * relative), verify the optional sha256 pin and register it on
 * [audio]. Registration delegates to the native core
 * ([ChelseaAudio.registerEmbeddingFile]), which re-validates from
 * disk. Nothing is registered when validation fails first.
 */
fun registerCatalogEntry(
    audio: ChelseaAudio,
    entry: EmbeddingCatalogEntry,
    baseDir: File? = null,
    overwrite: Boolean = false,
) {
    validateCatalogEntry(entry, audio.embeddingDim)
    val file = if (baseDir != null && !File(entry.file).isAbsolute) File(baseDir, entry.file) else File(entry.file)
    // Pure pre-validation (hash/dim/finite) before touching native state.
    val loaded = loadEmbeddingFile(file, audio.embeddingDim)
    if (!entry.sha256.isNullOrEmpty() && entry.sha256 != loaded.sha256) {
        throw invalid(
            "Embedding file sha256 mismatch for '${entry.id}': got ${loaded.sha256}, expected ${entry.sha256} (${file.absolutePath})",
        )
    }
    audio.registerEmbeddingFile(entry.id, file.absolutePath, entry.sha256, overwrite)
}

// --- Built-in catalog (phase 9) -------------------------------------------
//
// Exactly seven allowlisted MeanVC2 embeddings ship embedded in
// libchelsea: skye, sebastien, axel, harper, quinn, justus, solara —
// the voices pinned by the original public Voracle catalog
// (fox3000foxy/Voracle voices.json), each 1024 raw bytes / 256 finite
// float32 values. The private Fortune embedding and all
// Beatrice/Flamingo-pack weights are excluded. Redistribution in
// Chelsea Core was confirmed by the project owner (phase 9); no
// license name is asserted here — see docs/embeddings.md.

/** One built-in embedding entry (manifest facts; values via [loadBuiltinEmbedding]). */
data class BuiltinEmbedding(
    val id: String,
    val file: String,
    val dim: Int = DEFAULT_EMBEDDING_DIM,
    val bytes: Int = 1024,
    val sha256: String,
    val license: String? = null,
    val source: String? = null,
)

private const val BUILTIN_LICENSE_NOTE =
    "Redistribution in Chelsea Core confirmed by the project owner (owner confirmation 2026-12-19, phase 9; see docs/embeddings.md); no license name is asserted for this asset here."

/** The seven built-in embeddings in catalog order (pure data; no native lib needed). */
val BUILTIN_EMBEDDINGS: List<BuiltinEmbedding> = listOf(
    BuiltinEmbedding(
        id = "skye", file = "skye.f32",
        sha256 = "3542dfa239d636b47fab72588c73f705007eb4b556d9a2ff58b7508440b9e4ad",
        license = BUILTIN_LICENSE_NOTE,
        source = "Original public Voracle MeanVC2 catalog (fox3000foxy/Voracle voices.json), voices/skye.f32; SHA-256 verified against that catalog.",
    ),
    BuiltinEmbedding(
        id = "sebastien", file = "sebastien.f32",
        sha256 = "6ae6f8c21c9426bf9c407017e7e2345d3789b4e1d67add40dda0522512b0f044",
        license = BUILTIN_LICENSE_NOTE,
        source = "Original public Voracle MeanVC2 catalog (fox3000foxy/Voracle voices.json), voices/sebastien.f32; SHA-256 verified against that catalog.",
    ),
    BuiltinEmbedding(
        id = "axel", file = "axel.f32",
        sha256 = "be09c53c489fd6ee6bfe0cfb8c5b6e6b23459110dd52a2b389343eeb791c7014",
        license = BUILTIN_LICENSE_NOTE,
        source = "Original public Voracle MeanVC2 catalog (fox3000foxy/Voracle voices.json), voices/axel.f32; SHA-256 verified against that catalog.",
    ),
    BuiltinEmbedding(
        id = "harper", file = "harper.f32",
        sha256 = "59ab78fd0bfe2e1f7e93cd569bb426739b9c4ea3c796df6ae856d046fd555ec4",
        license = BUILTIN_LICENSE_NOTE,
        source = "Original public Voracle MeanVC2 catalog (fox3000foxy/Voracle voices.json), voices/harper.f32; SHA-256 verified against that catalog.",
    ),
    BuiltinEmbedding(
        id = "quinn", file = "quinn.f32",
        sha256 = "93f90df4aebaa9390e728a5c51c2d4b89b5cc3c0e954780e4a1f7a7aa75b7050",
        license = BUILTIN_LICENSE_NOTE,
        source = "Original public Voracle MeanVC2 catalog (fox3000foxy/Voracle voices.json), voices/quinn.f32; SHA-256 verified against that catalog.",
    ),
    BuiltinEmbedding(
        id = "justus", file = "justus.f32",
        sha256 = "74a70c9539b2a199339bcb2e0cbc8b9f0547ef46985fe62acfc3ee3ad3f8d466",
        license = BUILTIN_LICENSE_NOTE,
        source = "Original public Voracle MeanVC2 catalog (fox3000foxy/Voracle voices.json), voices/justus.f32; SHA-256 verified against that catalog.",
    ),
    BuiltinEmbedding(
        id = "solara", file = "solara.f32",
        sha256 = "c4cb9f792f600f9176f079e4acad44fce7eba629f29997f2802075c0a9fac3b5",
        license = BUILTIN_LICENSE_NOTE,
        source = "Original public Voracle MeanVC2 catalog (fox3000foxy/Voracle voices.json), voices/solara.f32; SHA-256 verified against that catalog.",
    ),
)

/** Built-in embedding ids in catalog order. */
val BUILTIN_EMBEDDING_IDS: List<String> = BUILTIN_EMBEDDINGS.map { it.id }

/** Lookup one built-in by exact id; null when unknown. Pure (no native lib). */
fun builtinEmbedding(id: String): BuiltinEmbedding? =
    BUILTIN_EMBEDDINGS.firstOrNull { it.id == id }

/**
 * Load one built-in embedding's values from the native library
 * (embedded copy; dimension/finiteness/SHA-256 pin validated in C++).
 * Throws [ChelseaException] NOT_FOUND for an unknown id (checked
 * against [BUILTIN_EMBEDDINGS] first, so no native call is made).
 */
fun loadBuiltinEmbedding(id: String): FloatArray {
    if (id.isEmpty()) {
        throw invalid("Built-in embedding id must be non-empty")
    }
    builtinEmbedding(id) ?: throw ChelseaException(
        ChelseaError.NOT_FOUND,
        "Unknown built-in embedding: $id (valid ids: ${BUILTIN_EMBEDDING_IDS.joinToString(", ")})",
    )
    return ChelseaNative.nativeLoadBuiltinEmbedding(id)
}

/** Register every built-in embedding on [audio] under its own id. */
fun registerAllBuiltinEmbeddings(audio: ChelseaAudio, overwrite: Boolean = false) {
    for (builtin in BUILTIN_EMBEDDINGS) {
        audio.registerBuiltinEmbedding(builtin.id, overwrite)
    }
}
