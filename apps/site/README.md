# Roomtone downloads

The [download site](https://roomtone-downloads.pages.dev/) runs on the free Cloudflare Pages project `roomtone-downloads`. The [public source](https://github.com/mrizyver/stream-app) and [releases](https://github.com/mrizyver/stream-app/releases) are on GitHub. The repository's main branch contains an audited source snapshot. It has its own history.

## Preview and deployment

Use Node 22.20.0. Run `npm ci` in the repository root for Playwright. From `apps/site`, run `npm run dev` and open [the preview](http://127.0.0.1:8788/). With the preview running, use `npm test` in another terminal. Browser checks use Chrome with muted audio. The tests generate temporary fixtures with the desktop manifest tool and intercept only the test browser's requests.

The [Roomtone downloads workflow](../../.github/workflows/pages.yml) tests the site for pull requests to `main`. Pull requests from this repository get a preview at `https://pr-<number>.roomtone-downloads.pages.dev`. Forks run the tests without deployment credentials. Pushes to `main`, including merges, deploy production. Each deployment checks the homepage and validates the release manifest at `/api/release`.

Configure `CLOUDFLARE_ACCOUNT_ID` as a GitHub Actions variable and `CLOUDFLARE_API_TOKEN` as a secret with Pages Edit on that account. For manual recovery, run `npm run deploy` from `apps/site` with Wrangler authorized for Pages. The room service has its own deployment.

## Release lookup

On each page load, `/api/release` reads [GitHub's latest release](https://api.github.com/repos/mrizyver/stream-app/releases/latest). It builds the manifest URL from the fixed project and numeric version, then checks the manifest and all six uploaded asset links. Installer sizes and available GitHub SHA-256 digests must match the manifest. The browser validates the manifest again and creates versioned download and checksum links. A successful response stays in the Pages edge cache for 60 seconds. Missing or invalid releases and network errors offer a retry. The site picks up each new release on a fresh page load after the cache expires. Installed clients update manually.

## Installer workflow

The GitHub repository variables `ROOMTONE_HOMEPAGE` and `ROOMTONE_MAINTAINER` are public package metadata. Set them to `https://roomtone-downloads.pages.dev` and `Roomtone <mr.izyver@gmail.com>`. The Windows 11 ARM64 workflow checks the desktop build and runs silent tests with synthetic media.

Use a clean checkout of the intended revision. Match the root package and lockfile versions. Run `npm ci`, `node node_modules/electron/install.js`, `npm run typecheck`, `npm test` and `npm run build`. Confirm the production HTTPS room origin in `dist/main.cjs`. Build the matching native helper before each platform package. Use a fresh Electron distribution for each target.

- Apple silicon on macOS uses `bash native/macos/build.sh`, then `npm run package -- --mac --arm64 --config.mac.identity=-`. Check the app with `codesign --verify --deep --strict` and the image with `hdiutil verify`.
- Linux x64 uses `make -C native/linux` with PipeWire development headers. Run `npm run package -- --linux --x64 --config.extraMetadata.homepage="$ROOMTONE_HOMEPAGE" --config.linux.maintainer="$ROOMTONE_MAINTAINER"` with RPM tooling installed.
- Windows x64 uses `native\windows\build.cmd` from an x64 Visual Studio developer prompt, then `npm run package -- --win --x64`.

Set the Electron Builder `--config.artifactName` to `Roomtone-<version>-mac-arm64.dmg`, `Roomtone-<version>-win-x64.exe` or `Roomtone-<version>-linux-x64.${ext}`. Replace `<version>` with the package version and keep the Linux extension placeholder literal. Copy only the DMG, EXE, DEB and RPM into a fresh flat directory. Run `node scripts/release/manifest.mjs <directory>` from the repository root. In that directory run `shasum -a 256 -c SHA256SUMS` or `sha256sum -c SHA256SUMS`. This completes the build-only check.

After publication approval, verify the version is new and tag the exact build revision. Upload the six verified files to a draft GitHub release. Compare the downloaded files with the originals before publishing the release as latest. Verify the public release, latest API response, site and all four downloads again.

## Verification

On 26 December 2026 the silent site tests passed at widths from 320 to 1440 pixels. They covered missing, incomplete and corrupt releases, wrong asset origins, timeouts, keyboard retry, reduced motion and versioned links. Seven mocked publication tests passed. The live site showed the pre-release state and retry button on desktop and mobile.

The 0.1.0 test installers were built from `e699d3c07f5459ab471030c0e474ab518a3537e8`. Type checking and 88 silent desktop unit tests passed. The Mac app signature and DMG checks passed. Linux and Windows were cross-built on Apple silicon using the Ubuntu x64 sysroot and LLVM MinGW. Extracted packages matched the built application and native helpers. The RPM header and payload digests passed. All four installer hashes matched the generated manifest. macOS uses ad hoc signing without notarization. Windows and Linux packages are unsigned. These checks cover packaging and file integrity. Installation and live calls on target computers remain untested.

The original v0.1.0 release used the GitLab CLI after the local build-only check. Chrome showed all four versioned links, sizes and checksums. The six registry files matched the local build byte for byte before publication. A second download through the public release links matched the original manifest and SHA256SUMS. All four public installers passed SHA-256 verification.
