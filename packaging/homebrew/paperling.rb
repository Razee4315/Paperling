# Homebrew cask for a personal tap (issue #212). The official homebrew/cask
# repository does not accept apps that fail Gatekeeper, and the macOS build is
# not signed and notarized yet. See packaging/README.md.
cask "paperling" do
  version "1.5.0"
  sha256 "d92318b8d3f8899e1e89a32d68ac24bbc5d0d4129c6b67001b8e470f48c1e00c"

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
    Paperling is not notarized by Apple yet, so macOS may say it is damaged.
    If it does, run this once and open it again:
      xattr -cr /Applications/Paperling.app
  EOS
end
