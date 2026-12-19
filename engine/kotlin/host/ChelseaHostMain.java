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

    public static void main(String[] args) throws Exception {
        if (args.length < 1 || args.length > 2) {
            System.err.println("Usage: ChelseaHostMain <models-dir> [workdir]");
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

            // Phase 7: embedding file loader (synthetic file only).
            if (args.length == 2) {
                java.io.File dir = new java.io.File(args[1]);
                dir.mkdirs();
                java.io.File f = new java.io.File(dir, "synthetic.f32");
                float[] vals = new float[dim];
                for (int i = 0; i < dim; i++) vals[i] = i * 0.001f - 0.128f;
                java.nio.ByteBuffer buf = java.nio.ByteBuffer.allocate(dim * 4)
                    .order(java.nio.ByteOrder.LITTLE_ENDIAN);
                for (float v : vals) buf.putFloat(v);
                java.nio.file.Files.write(f.toPath(), buf.array());
                String[] info = ChelseaNative.nativeInspectEmbeddingFile(f.getAbsolutePath());
                check(info != null && info.length == 3 && "256".equals(info[1]) && "1024".equals(info[2]),
                      "inspect synthetic.f32: " + java.util.Arrays.toString(info));
                float[] loaded = ChelseaNative.nativeLoadEmbeddingFile(f.getAbsolutePath());
                check(loaded.length == dim && loaded[10] == vals[10], "load synthetic.f32 values");
                check(ChelseaNative.nativeRegisterEmbeddingFile(
                          h, "from-file", f.getAbsolutePath(), info[0], false) == 0,
                      "registerEmbeddingFile with pin");
                check(ChelseaNative.nativeEmbeddingExists(h, "from-file") == 1, "from-file exists");
                check(ChelseaNative.nativeRegisterEmbeddingFile(
                          h, "bad-pin", f.getAbsolutePath(),
                          "0000000000000000000000000000000000000000000000000000000000000000", false) == -1,
                      "bad sha pin rejected");
                check(ChelseaNative.nativeEmbeddingExists(h, "bad-pin") == 0, "bad-pin not registered");
                check(ChelseaNative.nativeRemoveEmbedding(h, "from-file") == 0, "remove from-file");
            }

            // Phase 9: built-in embeddings (seven allowlisted ids).
            {
                String[][] builtins = {
                    {"skye", "3542dfa239d636b47fab72588c73f705007eb4b556d9a2ff58b7508440b9e4ad"},
                    {"sebastien", "6ae6f8c21c9426bf9c407017e7e2345d3789b4e1d67add40dda0522512b0f044"},
                    {"axel", "be09c53c489fd6ee6bfe0cfb8c5b6e6b23459110dd52a2b389343eeb791c7014"},
                    {"harper", "59ab78fd0bfe2e1f7e93cd569bb426739b9c4ea3c796df6ae856d046fd555ec4"},
                    {"quinn", "93f90df4aebaa9390e728a5c51c2d4b89b5cc3c0e954780e4a1f7a7aa75b7050"},
                    {"justus", "74a70c9539b2a199339bcb2e0cbc8b9f0547ef46985fe62acfc3ee3ad3f8d466"},
                    {"solara", "c4cb9f792f600f9176f079e4acad44fce7eba629f29997f2802075c0a9fac3b5"},
                };
                java.security.MessageDigest digest = java.security.MessageDigest.getInstance("SHA-256");
                for (String[] b : builtins) {
                    String id = b[0];
                    float[] values = ChelseaNative.nativeLoadBuiltinEmbedding(id);
                    check(values != null && values.length == dim, "load builtin " + id);
                    java.nio.ByteBuffer lb = java.nio.ByteBuffer.allocate(dim * 4)
                        .order(java.nio.ByteOrder.LITTLE_ENDIAN);
                    for (float v : values) {
                        check(Float.isFinite(v), "builtin " + id + " finite");
                        lb.putFloat(v);
                    }
                    StringBuilder hex = new StringBuilder(64);
                    for (byte x : digest.digest(lb.array())) {
                        hex.append("0123456789abcdef".charAt((x >> 4) & 0xf));
                        hex.append("0123456789abcdef".charAt(x & 0xf));
                    }
                    check(hex.toString().equals(b[1]), "builtin " + id + " sha pin");
                    check(ChelseaNative.nativeRegisterBuiltinEmbedding(h, id, false) == 0,
                          "register builtin " + id);
                    check(ChelseaNative.nativeEmbeddingExists(h, id) == 1, "builtin " + id + " exists");
                    float[] builtinGot = ChelseaNative.nativeGetEmbedding(h, id);
                    check(java.util.Arrays.equals(builtinGot, values), "builtin " + id + " get exact");
                    check(ChelseaNative.nativeSelectEmbedding(h, id) == 0, "select builtin " + id);
                    float[] y = ChelseaNative.nativeProcess(h, lcgFrame(777));
                    check(y != null, "process builtin " + id);
                    for (float v : y) check(Float.isFinite(v), "builtin " + id + " finite output");
                }
                check(ChelseaNative.nativeEmbeddingCount(h) == 7, "count 7 builtins");
                check(ChelseaNative.nativeRegisterBuiltinEmbedding(h, "skye", false) == -4,
                      "duplicate builtin rejected");
                check(ChelseaNative.nativeRegisterBuiltinEmbedding(h, "fortune", false) == -3,
                      "unknown builtin NOT_FOUND");
                // Restore synthetic target/state for the parity section.
                check(ChelseaNative.nativeTarget(h, synthetic(dim)) == 0, "restore target");
                check(ChelseaNative.nativeReset(h) == 0, "restore reset");
            }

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
