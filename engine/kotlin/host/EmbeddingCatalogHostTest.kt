package chelsea

import java.io.File
import java.nio.ByteBuffer
import java.nio.ByteOrder

/**
 * Host-JVM pure catalog test (phase 7) + built-in manifest test
 * (phase 9): exercises the Kotlin
 * [loadEmbeddingFile]/[inspectEmbeddingFile]/[validateCatalogEntry]
 * helpers against synthetic files generated in a temp directory,
 * and the pure [BUILTIN_EMBEDDINGS] manifest data. No native
 * library and no models are required.
 *
 * Usage: EmbeddingCatalogHostTestKt <workdir>
 */
fun main(args: Array<String>) {
    require(args.size == 1) { "Usage: EmbeddingCatalogHostTestKt <workdir>" }
    val dir = File(args[0])
    dir.mkdirs()

    fun check(cond: Boolean, label: String) {
        if (!cond) throw AssertionError("FAIL: $label")
    }

    val values = FloatArray(256) { it * 0.001f - 0.128f }
    val f32 = File(dir, "synthetic.f32")
    val buffer = ByteBuffer.allocate(256 * 4).order(ByteOrder.LITTLE_ENDIAN)
    for (v in values) buffer.putFloat(v)
    f32.writeBytes(buffer.array())

    val loaded = loadEmbeddingFile(f32)
    check(loaded.dim == 256 && loaded.bytes == 1024, "f32 dim/bytes")
    check(loaded.values.contentEquals(values), "f32 values exact")
    check(loaded.sha256 == inspectEmbeddingFile(f32).sha256, "inspect sha matches load")
    println("synthetic sha256=${loaded.sha256}")

    // .npy (256,) variant.
    val header = "{'descr': '<f4', 'fortran_order': False, 'shape': (256,), }"
        .padEnd(118, ' ')
    val npy = File(dir, "synthetic.npy")
    val prefix = byteArrayOf(0x93.toByte(), 'N'.code.toByte(), 'U'.code.toByte(), 'M'.code.toByte(),
        'P'.code.toByte(), 'Y'.code.toByte(), 1, 0, 118, 0)
    npy.writeBytes(prefix + header.toByteArray(Charsets.ISO_8859_1) + buffer.array())
    val npyLoaded = loadEmbeddingFile(npy).values
    val firstBad = (0 until 256).firstOrNull { npyLoaded[it] != values[it] }
    check(firstBad == null, "npy values exact (first mismatch index=$firstBad)")

    // Entry validation: good entry passes, beatrice/traversal/wrong-dim fail.
    validateCatalogEntry(
        EmbeddingCatalogEntry(id = "synthetic", file = "synthetic.f32", sha256 = loaded.sha256),
    )
    fun rejected(entry: EmbeddingCatalogEntry): Boolean = try {
        validateCatalogEntry(entry)
        false
    } catch (e: ChelseaException) {
        e.error == ChelseaError.INVALID_ARGUMENT
    }
    check(rejected(EmbeddingCatalogEntry(id = "x", file = "x.f32", engine = "beatrice")), "beatrice rejected")
    check(rejected(EmbeddingCatalogEntry(id = "../evil", file = "x.f32")), "traversal id rejected")
    check(rejected(EmbeddingCatalogEntry(id = "x", file = "x.f32", dim = 255)), "wrong dim rejected")
    check(rejected(EmbeddingCatalogEntry(id = "x", file = "x.f32", sha256 = "ZZZ")), "bad sha shape rejected")

    // Non-finite file rejected by the pure loader.
    val nanFile = File(dir, "nan.f32")
    val nanBuffer = ByteBuffer.allocate(256 * 4).order(ByteOrder.LITTLE_ENDIAN)
    for (v in values) nanBuffer.putFloat(v)
    nanBuffer.putFloat(4 * 7, Float.NaN)
    nanFile.writeBytes(nanBuffer.array())
    val nanRejected = try {
        loadEmbeddingFile(nanFile)
        false
    } catch (e: ChelseaException) {
        e.error == ChelseaError.INVALID_ARGUMENT
    }
    check(nanRejected, "NaN file rejected")

    // Phase 9: built-in manifest (pure data; values need the native lib).
    val pins = mapOf(
        "skye" to "3542dfa239d636b47fab72588c73f705007eb4b556d9a2ff58b7508440b9e4ad",
        "sebastien" to "6ae6f8c21c9426bf9c407017e7e2345d3789b4e1d67add40dda0522512b0f044",
        "axel" to "be09c53c489fd6ee6bfe0cfb8c5b6e6b23459110dd52a2b389343eeb791c7014",
        "harper" to "59ab78fd0bfe2e1f7e93cd569bb426739b9c4ea3c796df6ae856d046fd555ec4",
        "quinn" to "93f90df4aebaa9390e728a5c51c2d4b89b5cc3c0e954780e4a1f7a7aa75b7050",
        "justus" to "74a70c9539b2a199339bcb2e0cbc8b9f0547ef46985fe62acfc3ee3ad3f8d466",
        "solara" to "c4cb9f792f600f9176f079e4acad44fce7eba629f29997f2802075c0a9fac3b5",
    )
    check(BUILTIN_EMBEDDINGS.size == 7, "seven built-ins")
    check(BUILTIN_EMBEDDING_IDS == pins.keys.toList(), "builtin ids/order")
    for (builtin in BUILTIN_EMBEDDINGS) {
        check(builtin.file == "${builtin.id}.f32", "builtin ${builtin.id} file")
        check(builtin.dim == 256 && builtin.bytes == 1024, "builtin ${builtin.id} dim/bytes")
        check(builtin.sha256 == pins[builtin.id], "builtin ${builtin.id} sha pin")
        check(builtinEmbedding(builtin.id) == builtin, "builtin ${builtin.id} lookup")
    }
    check(builtinEmbedding("fortune") == null, "excluded id absent")
    check(builtinEmbedding("jessica") == null, "non-catalog id absent")

    println("EmbeddingCatalogHostTest PASS")
}
