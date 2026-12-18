package chelsea;

// Host-harness mirror of the Kotlin ChelseaException (same constructor
// signature the JNI bridge resolves).
public class ChelseaException extends RuntimeException {
    public final ChelseaError error;

    public ChelseaException(ChelseaError error, String message) {
        super("Chelsea " + error.name() + " (" + error.code + "): " + message);
        this.error = error;
    }
}
