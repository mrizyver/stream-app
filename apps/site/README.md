# Room Tone website

The [download site](https://roomtone-downloads.pages.dev/) runs on the free Cloudflare Pages project `roomtone-downloads`. The [public source](https://github.com/mrizyver/stream-app) and [releases](https://github.com/mrizyver/stream-app/releases) are on GitHub. The repository's main branch contains an audited source snapshot. It has its own history.

## Preview and deployment

Use Node 22.20.0. Run `npm ci` in the repository root for Playwright. From `apps/site`, run `npm run dev` and open [the preview](http://127.0.0.1:8788/). With the preview running, use `npm test` in another terminal. Browser checks use Chrome with muted audio. The tests generate temporary fixtures with the desktop manifest tool and intercept only the test browser's requests.

Before each deployment, choose the next version for both apps. Ask the owner if it is unclear. From the repository root, run `npm run version:deploy -- <major.minor.patch>` and commit the updated manifests. Both builds check the versions. Verify the web lobby and desktop preview against the release tag.

Run `npm run deploy` from `apps/site` with Wrangler authorized for Pages on the account that owns the project. This uploads `public/` and compiles `functions/` for the production branch `main`. Check the production URL and `/api/release` afterward. The room service has its own deployment.

## Articles and comments

The three articles live under `public/articles/`. Each has a canonical URL, a social preview image and Article metadata. When editing a JSON-LD script, update its SHA-256 hash in `public/_headers`. Keep the sitemap and the article slugs in `functions/api/comments.js` in sync.

The Pages project binds the `roomtone-comments` D1 database as `COMMENTS_DB`. Run `npx wrangler@4.177.0 d1 execute roomtone-comments --local --file migrations/0001_comments.sql` before the first local preview. The production database uses the same migration with `--remote`. Each browser receives a private author cookie on its first post. The server stores its digest and checks ownership before deleting a comment. A missing display name produces a three-word nickname.

## Release lookup

On each page load, `/api/release` reads [GitHub's latest release](https://api.github.com/repos/mrizyver/stream-app/releases/latest). It builds the manifest URL from the fixed project and numeric version, then checks the manifest, checksums and installer links. Schema 1 supports the older Apple silicon-only releases. Schema 2 requires both Mac architectures, Windows x64, Ubuntu x64 and Fedora x64. Installer sizes and available GitHub SHA-256 digests must match the manifest. The browser validates the manifest again and creates versioned download and checksum links. A successful response stays in the Pages edge cache for 60 seconds. Missing or invalid releases and network errors offer a retry. The site picks up each new release on a fresh page load after the cache expires. The desktop updater checks its own signed, versioned manifest.

## Installer workflow

The GitHub repository variables `ROOMTONE_HOMEPAGE` and `ROOMTONE_MAINTAINER` are public package metadata. Set them to `https://roomtone-downloads.pages.dev` and `Roomtone <mr.izyver@gmail.com>`. The Windows 11 ARM64 workflow checks the desktop build and runs silent tests with synthetic media.

Use a clean checkout of the intended revision. Match the root package and lockfile versions. Run `npm ci`, `node node_modules/electron/install.js`, `npm run typecheck`, `npm test` and `npm run build`. Confirm the production HTTPS room origin in `dist/main.cjs`. Build the matching native helper before each platform package. Use a fresh Electron distribution for each target.

- Build on Apple silicon and Intel runners with `bash native/macos/build.sh`, then `npm run package -- --mac --arm64 --config.mac.identity=-` or `npm run package -- --mac --x64 --config.mac.identity=-` respectively. Check the architecture of the app and helper with `lipo -archs`, the signature with `codesign --verify --deep --strict` and the image with `hdiutil verify`. Mount each DMG read-only and compare its `Roomtone-install.txt` to `native/macos/Roomtone-install.txt`.
- Linux x64 uses `make -C native/linux` with PipeWire development headers. Run `npm run package -- --linux --x64 --config.extraMetadata.homepage="$ROOMTONE_HOMEPAGE" --config.linux.maintainer="$ROOMTONE_MAINTAINER"` with RPM tooling installed.
- Windows x64 uses `native\windows\build.cmd` from an x64 Visual Studio developer prompt, then `npm run package -- --win --x64`.

Set the Electron Builder `--config.artifactName` to `Roomtone-<version>-mac-arm64.dmg`, `Roomtone-<version>-mac-x64.dmg`, `Roomtone-<version>-win-x64.exe` or `Roomtone-<version>-linux-x64.${ext}`. Replace `<version>` with the package version and keep the Linux extension placeholder literal. Copy only the two DMGs, EXE, DEB and RPM into a fresh flat directory. Run `node scripts/release/manifest.mjs <directory>` from the repository root. In that directory run `shasum -a 256 -c SHA256SUMS` or `sha256sum -c SHA256SUMS`. This completes the build-only check.

After publication approval, verify the version is new and tag the exact build revision. Sign the manifest and upload the eight verified files to a draft GitHub release. Compare the downloaded files with the originals before publishing the release as latest. Verify the public release, latest API response, site and all five downloads again.

## Desktop update signing

The release workflow pins the Ed25519 public key in each desktop build. Generate a dedicated key pair offline. Store the base64-encoded DER SPKI public key in the GitHub Actions repository variable `ROOMTONE_UPDATE_PUBLIC_KEY` and the base64-encoded DER PKCS8 private key in the Actions secret `ROOMTONE_UPDATE_SIGNING_KEY`. Keep a secure backup outside the repository. Never log the private key or expose it to build jobs. Changing the pinned key requires a manual upgrade for clients using the old key.

The publish job verifies SHA-256 checksums and runs `node scripts/release/sign-manifest.mjs release v<version>` with both keys. The script checks the tag and key pair, then writes a detached 64-byte signature to `roomtone.json.sig`. Verify this file against the exact bytes of `roomtone.json` using the pinned public key before enabling offers. This signature authenticates the manifest. macOS and Windows still apply their usual publisher checks.

For the first release with the pinned key, existing users install the new version manually. For subsequent releases, verify both Mac DMGs and the Windows EXE through the in-app flow. Keep the Store edition on Microsoft Store updates. Follow the [room service rollout](../../deploy/cloudflare/README.md#client-compatibility) to enable offers and decide whether to require an update.
