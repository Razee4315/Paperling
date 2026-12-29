# Homebrew cask for a personal tap (issue #212). The official homebrew/cask
# repository does not accept apps that fail Gatekeeper, and the macOS build is
# not signed and notarized yet. See packaging/README.md.
cask "paperling" do
  version "1.6.0"
  sha256 "8e511c3931e742ddce8091240bd1cbb8105ad5327b5a628d503c367205a7c662"

  url "https://github.com/Razee4315/Paperling/releases/download/v#{version}/Paperling_#{version}_universal.dmg"
  name "Paperling"
  desc "Markdown reader and editor"
  homepage "https://github.com/Razee4315/Paperling"

  livecheck do
    url :url
    strategy :github_latest
  end

  auto_updates true

  app "Paperling.app"

  zap trash: [
    "~/Library/Application Support/com.saqla.marklite",
    "~/Library/Caches/com.saqla.marklite",
    "~/Library/Saved Application State/com.saqla.marklite.savedState",
    "~/Library/WebKit/com.saqla.marklite",
  ]

  caveats <<~EOS
    Apple has not notarized Paperling. Check that the download came from
    https://github.com/Razee4315/Paperling/releases and review any warning
    in System Settings > Privacy & Security. Follow your device policy.
    Stop if you cannot verify the source or macOS reports malware or damage.
  EOS
end
