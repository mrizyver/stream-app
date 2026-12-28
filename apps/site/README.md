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

On each page load, `/api/release` reads [GitHub's latest release](https://api.github.com/repos/mrizyver/stream-app/releases/latest). It builds the manifest URL from the fixed project and numeric version, then checks the manifest and all six uploaded asset links. Installer sizes and available GitHub SHA-256 digests must match the manifest. The browser validates the manifest again and creates versioned download and checksum links. A successful response stays in the Pages edge cache for 60 seconds. Missing or invalid releases and network errors offer a retry. The site picks up each new release on a fresh page load after the cache expires. Installed clients update manually.

## Installer workflow

The GitHub repository variables `ROOMTONE_HOMEPAGE` and `ROOMTONE_MAINTAINER` are public package metadata. Set them to `https://roomtone-downloads.pages.dev` and `Roomtone <mr.izyver@gmail.com>`. The Windows 11 ARM64 workflow checks the desktop build and runs silent tests with synthetic media.

Use a clean checkout of the intended revision. Match the root package and lockfile versions. Run `npm ci`, `node node_modules/electron/install.js`, `npm run typecheck`, `npm test` and `npm run build`. Confirm the production HTTPS room origin in `dist/main.cjs`. Build the matching native helper before each platform package. Use a fresh Electron distribution for each target.

- Apple silicon on macOS uses `bash native/macos/build.sh`, then `npm run package -- --mac --arm64 --config.mac.identity=-`. Check the app with `codesign --verify --deep --strict` and the image with `hdiutil verify`.
- Linux x64 uses `make -C native/linux` with PipeWire development headers. Run `npm run package -- --linux --x64 --config.extraMetadata.homepage="$ROOMTONE_HOMEPAGE" --config.linux.maintainer="$ROOMTONE_MAINTAINER"` with RPM tooling installed.
- Windows x64 uses `native\windows\build.cmd` from an x64 Visual Studio developer prompt, then `npm run package -- --win --x64`.

Set the Electron Builder `--config.artifactName` to `Roomtone-<version>-mac-arm64.dmg`, `Roomtone-<version>-win-x64.exe` or `Roomtone-<version>-linux-x64.${ext}`. Replace `<version>` with the package version and keep the Linux extension placeholder literal. Copy only the DMG, EXE, DEB and RPM into a fresh flat directory. Run `node scripts/release/manifest.mjs <directory>` from the repository root. In that directory run `shasum -a 256 -c SHA256SUMS` or `sha256sum -c SHA256SUMS`. This completes the build-only check.

After publication approval, verify the version is new and tag the exact build revision. Upload the six verified files to a draft GitHub release. Compare the downloaded files with the originals before publishing the release as latest. Verify the public release, latest API response, site and all four downloads again.
