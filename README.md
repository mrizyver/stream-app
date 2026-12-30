# Roomtone

Watch a movie with your partner or friends while you talk. One person shares their screen and sound. Everyone can adjust the volume of the movie and each voice separately.

Roomtone is a free desktop app for two to five people. You can join with a display name and an invitation link. No account needed.

[Automated tests](https://github.com/mrizyver/stream-app/actions) · [Installer builds](https://github.com/mrizyver/stream-app/actions/workflows/release.yml) · [Release history](https://github.com/mrizyver/stream-app/releases)

## Get started

[Download Roomtone](https://roomtone-downloads.pages.dev/#downloads) for macOS, Windows (x64) or Linux (x64). The download page lists the Mac architectures available for the current release.

1. Open Roomtone, enter your name and select **Create a room**.
2. Select **Copy invite** and send the link privately to the people you want to watch with. They can paste it into Roomtone and select **Join room**.
3. Open the movie in your usual player. Select **Share screen**, choose the window and share its sound.

The [desktop guide](docs/roomtone-features.md) covers audio setup, playback controls and troubleshooting.

## Help shape Roomtone

We're a group of enthusiasts building Roomtone as a noncommercial project. Is there a feature you'd change, a screen you'd redesign or a step you'd make easier? We'd love to hear your ideas.

[Open an issue](https://github.com/mrizyver/stream-app/issues) to share an idea, report a problem or offer to help. A few sentences about what you tried and what you expected are enough. We welcome developers, engineers, testers, designers, marketers, writers, translators and anyone with an idea.

## Run locally

Install [Node.js](https://nodejs.org/) 22.20.0 or later. Run these commands from the repository root.

```sh
npm ci
npm run dev
```

This starts the desktop app and a local room server. To check a change before opening a pull request, run `npm run typecheck` and `npm test`.

For silent playback tests, run `npm run e2e -- tests/remote-playback.spec.ts`. For browser setup and checks, see the [web guide](apps/web/README.md).

On macOS, run `bash native/macos/build.sh` and then `npm run package:debug`. The build creates `Roomtone-debug.app` in `out/debug.noindex` with its own bundle identifier. Invitation links still open the installed release.

## License

Roomtone's code is available under the [PolyForm Noncommercial License 1.0.0](LICENSE). You can use, modify and share it for noncommercial purposes and submit changes through pull requests. Include the license or its URL and any required notices when sharing copies.

Commercial use requires separate permission. The license also permits certain uses by schools, charities and other organisations listed in its terms. Third-party dependencies retain their own licenses.
