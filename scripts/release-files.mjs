// WEB-48. The website checks the same inventory as the draft verifier.
// Keep the manifest writer independent so a wrong updater mapping fails verification.
export function releaseFiles(version) {
    const linuxRpm = `Paperling-${version}-1.x86_64.rpm`;
    const file = (rest) => `Paperling_${version}_${rest}`;
    const macUpdate = "Paperling_universal.app.tar.gz";

    // Updater entry -> the file it has to point at. The plain windows entries are
    // for the portable .exe and must be the setup.exe, not the .msi (INST-02).
    const UPDATES = {
        "windows-x86_64": file("x64-setup.exe"),
        "windows-x86_64-nsis": file("x64-setup.exe"),
        "windows-x86_64-msi": file("x64_en-US.msi"),
        "windows-aarch64": file("arm64-setup.exe"),
        "windows-aarch64-nsis": file("arm64-setup.exe"),
        "windows-aarch64-msi": file("arm64_en-US.msi"),
        "linux-x86_64": file("amd64.AppImage"),
        "linux-x86_64-appimage": file("amd64.AppImage"),
        "linux-x86_64-deb": file("amd64.deb"),
        "linux-x86_64-rpm": linuxRpm,
        "darwin-aarch64": macUpdate,
        "darwin-aarch64-app": macUpdate,
        "darwin-x86_64": macUpdate,
        "darwin-x86_64-app": macUpdate,
    };
    const signed = [...new Set(Object.values(UPDATES))];
    const EXPECTED = [
        "latest.json",
        ...signed,
        ...signed.map((name) => `${name}.sig`),
        file("universal.dmg"),
        file("x64-portable.zip"),
        file("aarch64.apk"),
    ];
    return { UPDATES, signed, EXPECTED, macUpdate };
}
