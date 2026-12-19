package chelsea

import java.io.File
import java.nio.ByteBuffer
import java.nio.ByteOrder

/**
 * Host-JVM pure catalog test (phase 7): exercises the Kotlin
 * [loadEmbeddingFile]/[inspectEmbeddingFile]/[validateCatalogEntry]
 * helpers against synthetic files generated in a temp directory.
 * No native library and no models are required.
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

    println("EmbeddingCatalogHostTest PASS")
}
