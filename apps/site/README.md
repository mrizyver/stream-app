# Roomtone downloads

The [download site](https://roomtone-downloads.pages.dev/) runs on the free Cloudflare Pages project `roomtone-downloads`. The [public source](https://gitlab.com/izyver/stream-app) and [releases](https://gitlab.com/izyver/stream-app/-/releases) are on GitLab. The repository's main branch contains an audited source snapshot. It has its own history.

## Preview and deployment

Use Node 22.20.0. Run `npm ci` in the repository root for Playwright. From `apps/site`, run `npm run dev` and open [the preview](http://127.0.0.1:8788/). With the preview running, use `npm test` in another terminal. Browser checks use Chrome with muted audio. The tests generate temporary fixtures with the desktop manifest tool and intercept only the test browser's requests.

Run `npm run deploy` from `apps/site` with Wrangler authorized for Pages on the account that owns the project. This uploads `public/` and compiles `functions/` for the production branch `main`. Check the production URL and `/api/release` afterward. The room service has its own deployment.

## Release lookup

On each page load, `/api/release` reads [GitLab's latest release](https://gitlab.com/api/v4/projects/izyver%2Fstream-app/releases/permalink/latest). It builds the manifest URL from the fixed project and numeric version, then checks the manifest and all six release links. The browser validates the manifest again and creates versioned download and checksum links. A successful response stays in the Pages edge cache for 60 seconds. Missing or invalid releases and network errors offer a retry. The site picks up each new release on a fresh page load after the cache expires. Installed clients update manually.

## Installer workflow

The GitLab project variables `ROOMTONE_HOMEPAGE` and `ROOMTONE_MAINTAINER` are public package metadata. They are set to `https://roomtone-downloads.pages.dev` and `Roomtone <mr.izyver@gmail.com>`. The GitLab web pipeline checks the desktop source and release logic. The first build used local packaging because GitLab's hosted macOS runners require paid access or open-source program eligibility.

Use a clean checkout of the intended revision. Match the root package and lockfile versions. Run `npm ci`, `node node_modules/electron/install.js`, `npm run typecheck`, `npm test` and `npm run build`. Confirm the production HTTPS room origin in `dist/main.cjs`. Build the matching native helper before each platform package. Use a fresh Electron distribution for each target.

- Apple silicon on macOS uses `bash native/macos/build.sh`, then `npm run package -- --mac --arm64 --config.mac.identity=-`. Check the app with `codesign --verify --deep --strict` and the image with `hdiutil verify`.
- Linux x64 uses `make -C native/linux` with PipeWire development headers. Run `npm run package -- --linux --x64 --config.extraMetadata.homepage="$ROOMTONE_HOMEPAGE" --config.linux.maintainer="$ROOMTONE_MAINTAINER"` with RPM tooling installed.
- Windows x64 uses `native\windows\build.cmd` from an x64 Visual Studio developer prompt, then `npm run package -- --win --x64`.

Set the Electron Builder `--config.artifactName` to `Roomtone-<version>-mac-arm64.dmg`, `Roomtone-<version>-win-x64.exe` or `Roomtone-<version>-linux-x64.${ext}`. Replace `<version>` with the package version and keep the Linux extension placeholder literal. Copy only the DMG, EXE, DEB and RPM into a fresh flat directory. Run `node scripts/release/manifest.mjs <directory>` from the repository root. In that directory run `shasum -a 256 -c SHA256SUMS` or `sha256sum -c SHA256SUMS`. This completes the build-only check.

After publication approval, verify the version is new and tag the exact build revision. Upload the six verified files to the public GitLab generic package `roomtone/<version>`. Compare the downloaded files with the originals. Create the release with one direct asset path per file, using the filename preceded by a slash. For future releases on a protected version tag, the manual GitLab publish job accepts the reviewed `ROOMTONE_MANIFEST_SHA256` and checks the staged files, remote tag and links. Verify the public release, latest API response, site and all four downloads again.

## Verification

On 26 December 2026 the silent site tests passed at widths from 320 to 1440 pixels. They covered missing, incomplete and corrupt releases, wrong asset origins, timeouts, keyboard retry, reduced motion and versioned links. Seven mocked publication tests passed. The live site showed the pre-release state and retry button on desktop and mobile.

The 0.1.0 test installers were built from `e699d3c07f5459ab471030c0e474ab518a3537e8`. Type checking and 88 silent desktop unit tests passed. The Mac app signature and DMG checks passed. Linux and Windows were cross-built on Apple silicon using the Ubuntu x64 sysroot and LLVM MinGW. Extracted packages matched the built application and native helpers. The RPM header and payload digests passed. All four installer hashes matched the generated manifest. macOS uses ad hoc signing without notarization. Windows and Linux packages are unsigned. These checks cover packaging and file integrity. Installation and live calls on target computers remain untested.

The approved [v0.1.0 release](https://gitlab.com/izyver/stream-app/-/releases/v0.1.0) used the GitLab CLI after the local build-only check. The site picked up the release without a deployment. Chrome showed all four versioned links, sizes and checksums. The six registry files matched the local build byte for byte before publication. A second download through the public release links matched the original [manifest](https://gitlab.com/izyver/stream-app/-/releases/v0.1.0/downloads/roomtone.json) and [SHA256SUMS](https://gitlab.com/izyver/stream-app/-/releases/v0.1.0/downloads/SHA256SUMS). All four public installers passed SHA-256 verification.
