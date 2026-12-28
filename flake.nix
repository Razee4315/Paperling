{
  description = "Paperling — the minimal, distraction-free Markdown editor with live preview, math, diagrams, and an optional AI assistant";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/b6c8664de9b6cc07fe5666a29f91884ba81197c4";
    flake-utils.url = "github:numtide/flake-utils/11707dc2f618dd54ca8739b309ec4fc024de578b";
  };

  outputs =
    { self
    , nixpkgs
    , flake-utils
    }:
    # PKG-01: only advertise the platform whose dependency closure is pinned
    # and verified. Other systems need their own hash and build validation.
    flake-utils.lib.eachSystem [ "x86_64-linux" ] (system:
      let
        pkgs = nixpkgs.legacyPackages.${system};
        isLinux = pkgs.stdenv.isLinux;
        pname = "paperling";
        version = (builtins.fromJSON (builtins.readFile ./package.json)).version;

        # Hashes of the sandboxed bun dependency fetch, per platform (Nix
        # fixed-output derivation: network access is allowed here and the
        # result is pinned by hash). Add a platform by building once and
        # copying the `got: sha256-...` line nix prints.
        bunDepsHashes = {
          x86_64-linux = "sha256-cJ/pMVoUO67fNu7mMhqoQVnjDmNBU87WXuCAp+UCY6o=";
        };

        # Dependency fetch (fixed-output, so the sandbox grants network).
        # Runs `bun install --frozen-lockfile` against the checked-in
        # bun.lock and exposes the resulting node_modules tree.
        bunDeps = pkgs.stdenvNoCC.mkDerivation {
          pname = "${pname}-bun-deps";
          inherit version;
          src = ./.;

          nativeBuildInputs = [ pkgs.bun ];

          buildPhase = ''
            export BUN_INSTALL_CACHE_DIR=$TMPDIR/bun-cache
            bun install --frozen-lockfile
          '';
          installPhase = ''
            mkdir -p "$out/node_modules"
            cp -r node_modules/. "$out/node_modules/"
          '';
          dontFixup = true;

          outputHashAlgo = "sha256";
          outputHashMode = "recursive";
          outputHash = bunDepsHashes.${system} or (throw ''
            paperling: no bun dependency hash for ${system}.
            Run `nix build` once and copy the `got: sha256-...` hash into
            bunDepsHashes in flake.nix.
          '');
        };

        # The webview frontend. Tauri's build.rs embeds the assets from
        # `frontendDist` (../dist) at compile time, so the Rust build needs
        # this directory in place before cargo runs. Offline: node_modules
        # comes from the pinned bunDeps output above.
        frontend = pkgs.stdenvNoCC.mkDerivation {
          name = "${pname}-frontend-${version}";
          src = ./.;

          nativeBuildInputs = [
            pkgs.bun
            # `bun run build` executes node_modules/.bin shims whose shebang
            # is /usr/bin/env — absent in the sandbox. node provides the
            # interpreter; patchShebangs rewrites the shim paths.
            pkgs.nodejs
          ];

          configurePhase = ''
            runHook preConfigure
            cp -a ${bunDeps}/node_modules ./node_modules
            chmod -R u+w node_modules
            patchShebangs node_modules/.bin
            runHook postConfigure
          '';

          buildPhase = ''
            runHook preBuild
            # Equivalent to `bun run build` (= tsc && vite build), but calling
            # the real entry points: the .bin shims are symlinks with
            # /usr/bin/env shebangs that patchShebangs cannot rewrite.
            node node_modules/typescript/bin/tsc
            node node_modules/vite/bin/vite.js build
            runHook postBuild
          '';

          installPhase = ''
            runHook preInstall
            cp -r dist "$out"
            runHook postInstall
          '';

          # No ELF artifacts to patch; the lockfile pinned the deps.
          dontFixup = true;
        };
      in
      {
        packages.default = pkgs.rustPlatform.buildRustPackage {
          pname = pname;
          inherit version;

          # Named "source" so sourceRoot can address source/src-tauri.
          src = builtins.path { path = ./.; name = "source"; };
          # The Rust crate lives in src-tauri with its own Cargo.lock.
          sourceRoot = "source/src-tauri";
          cargoLock.lockFile = ./src-tauri/Cargo.lock;
          # Direct Cargo builds skip the desktop CLI. Enable its packaging
          # feature so the window uses the embedded site even without Vite.
          buildFeatures = [ "tauri/custom-protocol" ];
          # PKG-03. Only the packaged executable defers updates to Nix.
          # Keep this build marker out of the development shell.
          PAPERLING_NIX_PACKAGE = "1";

          nativeBuildInputs = with pkgs;
            [
              pkg-config
            ]
            ++ pkgs.lib.optionals isLinux [
              gobject-introspection
              wrapGAppsHook3
            ];

          # Linux: the Tauri GTK/WebKit stack. macOS: Tauri uses the system
          # WKWebView through Rust bindings, so no extra libraries needed.
          buildInputs = with pkgs;
            pkgs.lib.optionals isLinux [
              glib
              gtk3
              libsoup_3
              webkitgtk_4_1
              cairo
              pango
              gdk-pixbuf
              openssl
              libayatana-appindicator
              librsvg
            ];

          # Tauri's build script embeds the frontend assets at compile time;
          # place the prebuilt dist where tauri.conf.json's `frontendDist`
          # (../dist, relative to src-tauri) points. The unpacked source tree
          # is read-only, so make it writable first.
          preBuild = ''
            chmod -R u+w ..
            cp -r ${frontend} ../dist
            chmod -R u+w ../dist
          '';

          # PKG-02. A dev-mode binary still installs but needs a Vite server.
          # Tauri keeps asset paths uncompressed. Check this build's entry
          # before wrapGAppsHook3 replaces the executable with a launcher.
          postInstall = ''
            entry=$(sed -nE "s@.*<script [^>]*src=['\"](/assets/[^'\"]+\.js)['\"].*@\1@p" ${frontend}/index.html)
            if [ -z "$entry" ] || [ ! -s "${frontend}$entry" ]; then
              echo "Missing Vite entry module in the frontend output" >&2
              exit 1
            fi
            if ! LC_ALL=C grep -aFq -- "$entry" "$out/bin/paperling"; then
              echo "Paperling did not embed $entry" >&2
              exit 1
            fi
          '';

          doCheck = false;

          meta = with pkgs.lib; {
            description = "A minimal, distraction-free Markdown editor";
            homepage = "https://github.com/Razee4315/Paperling";
            license = licenses.asl20;
            mainProgram = pname;
            platforms = [ "x86_64-linux" ];
          };
        };

        packages.${pname} = self.packages.${system}.default;

        devShells.default = pkgs.mkShell {
          packages = with pkgs;
            [
              bun
              rustc
              cargo
              pkg-config
            ]
            ++ pkgs.lib.optionals isLinux [
              gobject-introspection
              gtk3
              webkitgtk_4_1
              libsoup_3
            ];
        };

        apps.default = flake-utils.lib.mkApp {
          drv = self.packages.${system}.default;
        };
      });
}
