# Stream app engineering handoff

## Current prototype · 26 December 2026

The original handoff and product plan below predate the React renderer, local launcher, platform helpers and CI. The current implementation includes private rooms, camera and microphone previews, independent audio tracks, sender and listener controls, and a silent multi-client test.

Use Node 22.20.0 and the pinned dependencies. For local calls, build the platform helper and run `npm run dev`. This starts a loopback-only P2P coordinator on TCP 8787. The normal app plays audio. For remote calls run `npm run build` then `npm run start:remote`. See [remote setup](deploy/cloudflare/README.md) for the deployed Cloudflare Worker and free STUN configuration. New clients use direct WebRTC and old clients retain the legacy LiveKit API.

The **Call settings** panel controls camera and screen resolution, frame rate and automatic adjustment. Defaults are 720p camera, 1080p screen, 30 FPS and automatic adjustment. A slow viewer's connection reduces or pauses that viewer's camera feed before reducing the presentation. App audio and screen video share a WebRTC stream. Paired playback uses a bounded delay adjustment when the browser reports both playout timestamps.

See the [Roomtone desktop guide](docs/roomtone-features.md) for sharing, playback permissions, app-wide Space and floating PiP. Rebuild the presenter helper with `bash native/macos/build.sh`, `native\windows\build.cmd` in an MSVC prompt or `make -C native/linux` with PipeWire and GLib development headers. The screen picker asks the presenter to allow playback. The helper requests macOS Accessibility access, checks the current Windows media session or checks MPRIS on Linux. Only successful checks enable grants. The shield on the share retries access and manages individual grants. The floating window shows the speaker and playback feedback. Full-display capture may include this window.

Run `npm run e2e -- tests/remote-playback.spec.ts` for the muted three-client checks. Test mode replaces native Play/Pause with a mock, and the test intercepts the Electron IPC handler to count requests and return simulated outcomes. Keep real media commands out of automated tests.

Run `ROOMTONE_TEST_UDP=1 npm run e2e -- tests/bandwidth.spec.ts` for both silent bandwidth tests. The three-client test controls the per-viewer estimate and checks received frames, audio and timing. The two-client test routes actual encrypted UDP packets through a local 1.5 Mbps bottleneck, checks the selected ports, then removes the cap. The UDP test requires a non-loopback IPv4 interface. The five-client test uses 480p at 15 FPS with automatic adjustment off. Earlier LiveKit results below are historical.

On 26 December 2026, the P2P build passed type checking, 97 unit tests, all nine silent Electron tests including UDP shaping, and the hosted two-client check. The three-client test measured a 61.6 ms absolute audio/video offset at the 95th percentile across 55 matched pulses. The UDP test paused the camera, reduced the presentation to 480p at 15 FPS and restored 1080p at 30 FPS with a 720p camera. These are digital measurements on one Mac. Calls across separate networks and physical playback remain unverified.

Automated tests must remain silent. The Electron suite uses muted windows, fake devices and digital measurements. Run `npm test` and `npm run e2e` with loopback access. Set `ROOMTONE_SOAK_SECONDS=7200` for a two-hour five-client run with memory sampling and a 100 ms p95 synchronization target. The optional macOS capture test requires a 48 kHz BlackHole 2ch virtual device. Its player opens that device directly and fails if unavailable.
