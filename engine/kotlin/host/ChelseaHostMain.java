package chelsea;

import java.util.Arrays;

/**
 * Host-JVM validation of the JNI bridge with the public model fixture.
 * Mirrors the C/Python/Node parity scenario step-for-step. Exits non-zero
 * on any mismatch; prints PASS with the total sample count on success.
 * Usage: ChelseaHostMain <models-dir>
 */
public final class ChelseaHostMain {
    static void check(boolean cond, String what) {
        if (!cond) throw new AssertionError("FAIL: " + what);
    }

    static float[] synthetic(int dim) {
        float[] v = new float[dim];
        if (dim > 0) v[0] = 1f;
        return v;
    }

    // Same synthetic sequence as the C/Python/Node tests: sine + cosine mix
    // is expensive to reproduce identically across languages; instead use
    // deterministic pseudo-values from a shared LCG defined per-test.
    static float[] lcgFrame(int seed) {
        float[] x = new float[960];
        int s = seed;
        for (int i = 0; i < x.length; i++) {
            s = (s * 1103515245 + 12345) & 0x7fffffff;
            x[i] = (s / 1073741824f - 1f) * 0.1f;
        }
        return x;
    }

    public static void main(String[] args) {
        if (args.length != 1) {
            System.err.println("Usage: ChelseaHostMain <models-dir>");
            System.exit(2);
        }
        String models = args[0];
        int dim = ChelseaNative.nativeEmbeddingDim();
        check(dim == 256, "embedding dim 256, got " + dim);

        long h = ChelseaNative.nativeCreate(models, synthetic(dim));
        check(h != 0, "create handle, lastError=" + ChelseaNative.nativeLastError());
        int total = 0;
        try {
            // Registry scenario.
            check(ChelseaNative.nativeRegisterEmbedding(h, "alt", synthetic(dim), false) == 0,
                  "register alt");
            check(ChelseaNative.nativeEmbeddingExists(h, "alt") == 1, "exists alt");
            check(ChelseaNative.nativeEmbeddingCount(h) == 1, "count 1");
            check("alt".equals(ChelseaNative.nativeEmbeddingList(h)), "list alt");
            float[] got = ChelseaNative.nativeGetEmbedding(h, "alt");
            check(got.length == dim && got[0] == 1f && got[1] == 0f, "get alt values");
            check(ChelseaNative.nativeSelectEmbedding(h, "alt") == 0, "select alt");
            check("alt".equals(ChelseaNative.nativeSelectedEmbedding(h)), "selected alt");
            check(ChelseaNative.nativeRemoveEmbedding(h, "alt") == -2, "remove selected rejected");
            check(ChelseaNative.nativeTarget(h, synthetic(dim)) == 0, "direct target");
            check("".equals(ChelseaNative.nativeSelectedEmbedding(h)), "selection cleared");
            check(ChelseaNative.nativeRemoveEmbedding(h, "alt") == 0, "remove alt");
            check(ChelseaNative.nativeEmbeddingExists(h, "alt") == 0, "alt gone");
            check(ChelseaNative.nativeRegisterEmbedding(h, "bad", new float[255], false) == -1,
                  "wrong dim rejected");
            float[] nan = synthetic(dim); nan[3] = Float.NaN;
            check(ChelseaNative.nativeRegisterEmbedding(h, "bad2", nan, false) == -1,
                  "NaN rejected");
            check(ChelseaNative.nativeRegisterEmbedding(h, "dup", synthetic(dim), false) == 0,
                  "register dup");
            check(ChelseaNative.nativeRegisterEmbedding(h, "dup", synthetic(dim), false) == -4,
                  "dup without overwrite rejected");
            check(ChelseaNative.nativeRemoveEmbedding(h, "dup") == 0, "remove dup");

            // Configure validation.
            check(ChelseaNative.nativeConfigure(h, 0, 8, 4, 0, true, true, true, 1f, 1f) == -1,
                  "steps=0 rejected");

            // Process 50 frames, finish, second finish empty, reset clears.
            float[] frame = lcgFrame(12345);
            for (int i = 0; i < 50; i++) {
                float[] y = ChelseaNative.nativeProcess(h, frame);
                check(y != null, "process non-null frame " + i);
                for (float v : y) check(Float.isFinite(v), "finite output");
                total += y.length;
            }
            float[] tail = ChelseaNative.nativeFinish(h);
            check(tail != null && tail.length > 0, "finish non-empty");
            total += tail.length;
            float[] tail2 = ChelseaNative.nativeFinish(h);
            check(tail2 != null && tail2.length == 0, "second finish empty");
            try {
                ChelseaNative.nativeProcess(h, frame);
                check(false, "process after finish must fail");
            } catch (ChelseaException e) {
                check(e.error == ChelseaError.INVALID_ARGUMENT, "process-after-finish code");
            }
            check(ChelseaNative.nativeReset(h) == 0, "reset");
            float[] y = ChelseaNative.nativeProcess(h, frame);
            check(y != null, "process after reset");
            System.out.println("PASS " + total);
        } finally {
            ChelseaNative.nativeDestroy(h);
        }
    }
}
