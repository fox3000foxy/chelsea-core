package chelsea

/**
 * Chelsea Core — Kotlin/JNI binding (48 kHz audio pipeline).
 *
 * Thin JNI wrapper over the stable `chelsea_audio_*` C ABI (see
 * chelsea_audio.h). No inference is duplicated in Kotlin; the native
 * library (`libchelsea`, JNI bridge `libchelsea_jni`) does all DSP/ONNX work.
 *
 * Lifecycle: [close] is mandatory and idempotent; the native handle is
 * released exactly once. Using the object after close throws
 * [ChelseaException] with [ChelseaError.INVALID_STATE]. Close is also
 * enforced by [AutoCloseable] so `use {}` blocks work.
 *
 * Thread safety: one instance must be used from one thread at a time;
 * distinct instances may be used concurrently (last-error is thread-local
 * in native code).
 */
object ChelseaNative {
    init {
        // Android: System.loadLibrary("chelsea_jni") loads libchelsea_jni.so
        // which links libchelsea. Desktop JVM tests may preload the full
        // path via System.load(...) before constructing ChelseaAudio.
        System.loadLibrary("chelsea_jni")
    }

    @JvmField
    val embeddingDim: Int = nativeEmbeddingDim()

    @JvmStatic external fun nativeEmbeddingDim(): Int
    @JvmStatic external fun nativeCreate(models: String, target: FloatArray): Long
    @JvmStatic external fun nativeDestroy(handle: Long)
    @JvmStatic external fun nativeReset(handle: Long): Int
    @JvmStatic external fun nativeConfigure(
        handle: Long, steps: Int, past: Int, future: Int, pitch: Double,
        pre: Boolean, post: Boolean, vc: Boolean,
        preStrength: Float, postStrength: Float,
    ): Int
    @JvmStatic external fun nativeAdaptive(handle: Long, model: String?): Int
    @JvmStatic external fun nativeTarget(handle: Long, target: FloatArray): Int
    @JvmStatic external fun nativeProcess(handle: Long, input: FloatArray): FloatArray
    @JvmStatic external fun nativeFinish(handle: Long): FloatArray
    @JvmStatic external fun nativeLastError(): String

    // Embedding registry (mirrors chelsea_audio_embedding_*).
    @JvmStatic external fun nativeRegisterEmbedding(
        handle: Long, name: String, values: FloatArray, overwrite: Boolean,
    ): Int
    @JvmStatic external fun nativeEmbeddingExists(handle: Long, name: String): Int
    @JvmStatic external fun nativeEmbeddingCount(handle: Long): Int
    @JvmStatic external fun nativeEmbeddingList(handle: Long): String
    @JvmStatic external fun nativeGetEmbedding(handle: Long, name: String): FloatArray
    @JvmStatic external fun nativeSelectedEmbedding(handle: Long): String
    @JvmStatic external fun nativeRemoveEmbedding(handle: Long, name: String): Int
    @JvmStatic external fun nativeSelectEmbedding(handle: Long, name: String): Int

    // Optional embedding files (phase 7; shared C++ loader).
    @JvmStatic external fun nativeRegisterEmbeddingFile(
        handle: Long, name: String, path: String, sha256: String?, overwrite: Boolean,
    ): Int
    @JvmStatic external fun nativeLoadEmbeddingFile(path: String): FloatArray
    /** @return [sha256, dim, bytes] as strings. */
    @JvmStatic external fun nativeInspectEmbeddingFile(path: String): Array<String>?

    // Built-in embeddings (phase 9; embedded in libchelsea).
    @JvmStatic external fun nativeRegisterBuiltinEmbedding(
        handle: Long, id: String, overwrite: Boolean,
    ): Int
    @JvmStatic external fun nativeLoadBuiltinEmbedding(id: String): FloatArray
}

/** Numeric codes mirroring `CHELSEA_ERR_*` in chelsea.h. */
enum class ChelseaError(val code: Int) {
    OK(0),
    INVALID_ARGUMENT(-1),
    INVALID_STATE(-2),
    NOT_FOUND(-3),
    ALREADY_EXISTS(-4),
    INTERNAL(-5);

    companion object {
        fun fromCode(code: Int): ChelseaError =
            values().firstOrNull { it.code == code } ?: INTERNAL
    }
}

class ChelseaException(val error: ChelseaError, message: String) :
    RuntimeException("Chelsea ${error.name} (${error.code}): $message")

/**
 * 48 kHz pipeline handle.
 *
 * @param models directory containing the ONNX sessions.
 * @param target direct embedding (must have [ChelseaNative.embeddingDim]
 *   finite values); copied natively, caller keeps ownership.
 */
class ChelseaAudio(models: String, target: FloatArray) : AutoCloseable {
    private var handle: Long = 0L
    @Volatile private var closed: Boolean = false

    init {
        val h = ChelseaNative.nativeCreate(models, target)
        if (h == 0L) {
            throw ChelseaException(
                ChelseaError.INTERNAL,
                ChelseaNative.nativeLastError().ifEmpty { "nativeCreate failed" },
            )
        }
        handle = h
    }

    /** Expected speaker-embedding dimension (256 for the current models). */
    val embeddingDim: Int get() = ChelseaNative.embeddingDim

    private fun ensureOpen() {
        if (closed || handle == 0L) {
            throw ChelseaException(ChelseaError.INVALID_STATE, "Closed ChelseaAudio handle")
        }
    }

    private fun check(code: Int) {
        if (code != ChelseaError.OK.code) {
            throw ChelseaException(
                ChelseaError.fromCode(code),
                ChelseaNative.nativeLastError(),
            )
        }
    }

    override fun close() {
        if (!closed) {
            closed = true
            val h = handle
            handle = 0L
            if (h != 0L) ChelseaNative.nativeDestroy(h)
        }
    }

    fun reset() {
        ensureOpen()
        check(ChelseaNative.nativeReset(handle))
    }

    fun configure(
        steps: Int = 2, past: Int = 8, future: Int = 4, pitch: Double = 0.0,
        pre: Boolean = true, post: Boolean = true, vc: Boolean = true,
        preStrength: Float = 1f, postStrength: Float = 1f,
    ) {
        ensureOpen()
        check(
            ChelseaNative.nativeConfigure(
                handle, steps, past, future, pitch, pre, post, vc,
                preStrength, postStrength,
            )
        )
    }

    /** Enable adaptive pitch with a CREPE model path, or disable with null. */
    fun adaptive(model: String?) {
        ensureOpen()
        check(ChelseaNative.nativeAdaptive(handle, model))
    }

    /** Direct target API: load [target] and clear the registry selection. */
    fun setTarget(target: FloatArray) {
        ensureOpen()
        check(ChelseaNative.nativeTarget(handle, target))
    }

    /** Process exactly 960 mono samples at 48 kHz; returns a fresh array. */
    fun process(input: FloatArray): FloatArray {
        ensureOpen()
        require(input.size == 960) { "Expected 960 samples, got ${input.size}" }
        return ChelseaNative.nativeProcess(handle, input)
    }

    /** Drain with 1.2 s of zero padding; reset before reuse. */
    fun finish(): FloatArray {
        ensureOpen()
        return ChelseaNative.nativeFinish(handle)
    }

    // -- Embedding registry -------------------------------------------------
    fun registerEmbedding(name: String, values: FloatArray, overwrite: Boolean = false) {
        ensureOpen()
        check(ChelseaNative.nativeRegisterEmbedding(handle, name, values, overwrite))
    }

    fun embeddingExists(name: String): Boolean {
        ensureOpen()
        val rc = ChelseaNative.nativeEmbeddingExists(handle, name)
        if (rc < 0) check(rc)
        return rc != 0
    }

    fun embeddingCount(): Int {
        ensureOpen()
        val rc = ChelseaNative.nativeEmbeddingCount(handle)
        if (rc < 0) check(rc)
        return rc
    }

    fun embeddingList(): List<String> {
        ensureOpen()
        val text = ChelseaNative.nativeEmbeddingList(handle)
        return if (text.isEmpty()) emptyList() else text.split("\n")
    }

    fun getEmbedding(name: String): FloatArray {
        ensureOpen()
        return ChelseaNative.nativeGetEmbedding(handle, name)
    }

    fun selectedEmbedding(): String {
        ensureOpen()
        return ChelseaNative.nativeSelectedEmbedding(handle)
    }

    fun removeEmbedding(name: String) {
        ensureOpen()
        check(ChelseaNative.nativeRemoveEmbedding(handle, name))
    }

    fun selectEmbedding(name: String) {
        ensureOpen()
        check(ChelseaNative.nativeSelectEmbedding(handle, name))
    }

    /**
     * Load an embedding file (.f32 raw f32le or restricted .npy) from
     * disk and register it under [name]. The native core validates
     * dimension, finiteness, and the optional [sha256] pin (64
     * lowercase hex). [name] must be a catalog-style id. See
     * `docs/embeddings.md` (the seven built-ins are separate).
     */
    fun registerEmbeddingFile(
        name: String,
        path: String,
        sha256: String? = null,
        overwrite: Boolean = false,
    ) {
        ensureOpen()
        check(ChelseaNative.nativeRegisterEmbeddingFile(handle, name, path, sha256, overwrite))
    }

    /**
     * Register a built-in embedding under its own id (phase 9; seven
     * allowlisted ids — see [BUILTIN_EMBEDDINGS]). The native core
     * validates the embedded copy (dimension/finiteness/SHA-256 pin).
     * Unknown ids throw [ChelseaError.NOT_FOUND] without mutating the
     * registry. See `docs/embeddings.md`.
     */
    fun registerBuiltinEmbedding(id: String, overwrite: Boolean = false) {
        ensureOpen()
        check(ChelseaNative.nativeRegisterBuiltinEmbedding(handle, id, overwrite))
    }
}

/** Deterministic synthetic embedding for tests/examples (never a real voice). */
fun syntheticEmbedding(dim: Int = 256): FloatArray {
    val values = FloatArray(dim)
    if (dim > 0) values[0] = 1f
    return values
}
