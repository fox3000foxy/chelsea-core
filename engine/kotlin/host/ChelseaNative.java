package chelsea;

/**
 * Host-JVM harness declarations with the exact JNI signatures the Kotlin
 * wrapper (ChelseaNative object) uses. This class exists ONLY so the JNI
 * bridge can be exercised on a desktop JVM without kotlinc; the shipped
 * Kotlin binding uses the ChelseaNative object in ChelseaAudio.kt.
 * Method names/signatures must stay in sync with ChelseaAudio.kt.
 */
public final class ChelseaNative {
    static {
        System.loadLibrary("chelsea_jni");
    }

    public static native int nativeEmbeddingDim();
    public static native long nativeCreate(String models, float[] target);
    public static native void nativeDestroy(long handle);
    public static native int nativeReset(long handle);
    public static native int nativeConfigure(
        long handle, int steps, int past, int future, double pitch,
        boolean pre, boolean post, boolean vc,
        float preStrength, float postStrength);
    public static native int nativeAdaptive(long handle, String model);
    public static native int nativeTarget(long handle, float[] target);
    public static native float[] nativeProcess(long handle, float[] input);
    public static native float[] nativeFinish(long handle);
    public static native String nativeLastError();

    public static native int nativeRegisterEmbedding(
        long handle, String name, float[] values, boolean overwrite);
    public static native int nativeEmbeddingExists(long handle, String name);
    public static native int nativeEmbeddingCount(long handle);
    public static native String nativeEmbeddingList(long handle);
    public static native float[] nativeGetEmbedding(long handle, String name);
    public static native String nativeSelectedEmbedding(long handle);
    public static native int nativeRemoveEmbedding(long handle, String name);
    public static native int nativeSelectEmbedding(long handle, String name);
    public static native int nativeRegisterEmbeddingFile(
        long handle, String name, String path, String sha256, boolean overwrite);
    public static native float[] nativeLoadEmbeddingFile(String path);
    public static native String[] nativeInspectEmbeddingFile(String path);
    public static native int nativeRegisterBuiltinEmbedding(
        long handle, String id, boolean overwrite);
    public static native float[] nativeLoadBuiltinEmbedding(String id);

    private ChelseaNative() {}
}
