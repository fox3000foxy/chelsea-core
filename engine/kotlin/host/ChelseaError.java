package chelsea;

// Host-harness mirror of the Kotlin ChelseaError enum (same class/name and
// valueOf semantics) so the JNI bridge can be validated without kotlinc.
public enum ChelseaError {
    OK(0), INVALID_ARGUMENT(-1), INVALID_STATE(-2),
    NOT_FOUND(-3), ALREADY_EXISTS(-4), INTERNAL(-5);

    public final int code;
    ChelseaError(int code) { this.code = code; }

    public static ChelseaError fromCode(int code) {
        for (ChelseaError e : values()) if (e.code == code) return e;
        return INTERNAL;
    }
}
