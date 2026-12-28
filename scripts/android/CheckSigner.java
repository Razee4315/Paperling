import com.android.apksig.ApkVerifier;
import java.io.File;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HexFormat;
import java.util.List;

/** Verify the APK signer against the release pin or the test runner's public DER certificate. */
public final class CheckSigner {
    // ANDR-SIGN-02. Both release paths require this public certificate fingerprint.
    private static final byte[] RELEASE_SHA256 = HexFormat.of().parseHex(
        "3ad2ec64ee2a6d395919732b45d34ff070aeadf7238ebf15b0835e52f1cb3737");

    private static boolean matches(boolean verified, List<byte[]> signers, int generations,
                                   byte[] expected, boolean pinned) throws NoSuchAlgorithmException {
        // For v3 the SDK can report just the newest signer. A rotation would
        // require an explicit review of the lineage and the release pin.
        if (!verified || generations > 1 || signers.size() != 1 || expected.length == 0) return false;
        byte[] signer = signers.get(0);
        if (signer.length == 0) return false;
        return Arrays.equals(pinned ? MessageDigest.getInstance("SHA-256").digest(signer) : signer, expected);
    }

    private static void selfTest() throws Exception {
        ApkVerifier.Builder.class.getConstructor(File.class);
        byte[] cert = {1, 2, 3};
        byte[] other = {1, 2, 4};
        // Cover both exact DER matching and a known SHA-256 fixture without any signing key.
        byte[] digest = HexFormat.of().parseHex(
            "039058c6f2c0cb492c533b0a4d14ef77cc0f78abccced5287d84a1a2011cfb81");
        for (boolean pinned : new boolean[]{false, true}) {
            byte[] expected = pinned ? digest : cert;
            if (!matches(true, List.of(cert.clone()), 0, expected, pinned)
                || !matches(true, List.of(cert), 1, expected, pinned)
                || matches(false, List.of(cert), 0, expected, pinned)
                || matches(true, List.of(), 0, expected, pinned)
                || matches(true, List.of(other), 0, expected, pinned)
                || matches(true, List.of(cert, cert), 0, expected, pinned)
                || matches(true, List.of(cert), 2, expected, pinned)
                || matches(true, List.of(new byte[0]), 0, new byte[0], pinned)) {
                throw new IllegalStateException("APK signer self-test failed");
            }
        }
        System.out.println("Verified signer API availability and certificate comparison fixtures.");
    }

    public static void main(String[] args) throws Exception {
        if (args.length == 1 && "--self-test".equals(args[0])) {
            selfTest();
            return;
        }
        boolean release = args.length == 2 && "--release".equals(args[0]);
        if (!release && args.length != 1) throw new IllegalArgumentException("Expected [--release] <APK>");
        byte[] expected = release ? RELEASE_SHA256 : System.in.readAllBytes();
        var result = new ApkVerifier.Builder(new File(args[release ? 1 : 0])).build().verify();
        // A source stamp is separate from the verified APK signers.
        List<byte[]> signers = new ArrayList<>();
        for (var cert : result.getSignerCertificates()) {
            signers.add(cert.getEncoded());
        }
        var lineage = result.getSigningCertificateLineage();
        int generations = lineage == null ? 0 : lineage.size();
        System.out.printf("SDK verified=%s, APK signer count=%d, lineage size=%d%n",
            result.isVerified(), signers.size(), generations);
        if (!matches(result.isVerified(), signers, generations, expected, release)) {
            throw new SecurityException("Expected one verified, unrotated signer matching the "
                + (release ? "release pin" : "CI debug certificate"));
        }
        if (release) System.out.println("Verified release certificate SHA-256 " + HexFormat.of().formatHex(expected));
    }
}
