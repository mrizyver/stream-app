# Roomtone in a browser

Open the lobby, enter a name and choose **Create a room**. Copy the invitation from the call bar. Anyone with the link can join a room of up to five people. Both desktop and browser invitations offer **Open desktop app**, **Open in browser** and **Download desktop app**. Paste either link into the invitation field to skip the choice page. A guest can watch and listen with camera and microphone off. Turn on each input explicitly or preview it before joining.

Use desktop Google Chrome to present. Open the film in its own tab. Choose **Share film**, select that tab and enable tab audio. If Chrome returns picture alone, retry or confirm video-only sharing. **Mute stream sound** keeps the capture running. **Stop sharing** releases both tracks. Operate the film player in its own tab.

When a desktop presenter grants playback control, press **Space** to play or pause and **←** or **→** to seek a supported Chrome window. You can also use **<** and **>** or the three controls on the film. Select a film first when several are visible. Hover over a disabled control for the reason. A web presenter controls playback in the shared tab.

Safari, Edge and Firefox can own rooms, talk, use cameras and watch a Chrome presentation. Their sharing button explains the Chrome requirement and offers the invitation. A participant can present independently of room ownership. Leaving as host clears the host controls. Replace a link to prevent new joins using the old one, or end the room to disconnect everyone.

Open the audio menu on a person's tile for voice or on the film for its soundtrack. The gains and mutes are local to each listener. Select an output if the browser exposes it. The system default works without input access. The audio menu also controls the microphone gain and global speaker mute. Use **Start audio** if the browser blocks playback. When you return to the call, Roomtone resumes an interrupted audio context and retries paused outputs. If the browser still requires a gesture, use **Start audio**.

Choose Auto, Grid, Sidebar or Spotlight. Fullscreen offers a movable speaker tile. Move the pointer to reveal the bottom bar with playback, camera, microphone, stream audio and fullscreen controls. It hides after three seconds of inactivity unless you hover over it, focus a control or open a menu. Focus the speaker tile and use arrow keys to move it and plus or minus to resize. A separate speaker window with local microphone and camera controls is available where Document Picture-in-Picture works. The browser handles its placement and permissions.

Call settings include camera resolution, film resolution, frame rate, per-viewer quality adjustment, and diagnostics. Roomtone keeps up to 1,000 named events for seven days, with an in-memory fallback. Copy or download the timestamps and event names. Preferences can include your display name and device choices. Invitation codes, host keys and session tokens stay out of preferences and logs.

### Browser privacy

The invitation code stays in the URL fragment until you submit the join form. The browser sends the code and display name to the room service through the same-origin proxy. The coordinator uses the client address for rate limits. The host key and session token stay in memory. WebRTC connects participants directly, so other participants may learn your IP address. Chrome shares picture and sound from the chosen tab. Your microphone and camera require separate actions.

The browser stores preferences locally, including device identifiers and microphone gain. Clear this site's data to reset them. Diagnostics contain timestamps and named events. Roomtone filters out entries older than seven days when it reads or writes the history. Logs stay local unless you copy or download them. Browser storage can fall back to memory.

## Local development

Use Node 22.20.0. In the repository root run `npm ci` once. In two terminals under `apps/web` run these commands separately.

```sh
npm run rooms
```

```sh
npm run dev
```

Open [the local lobby](http://127.0.0.1:5174/). The in-memory room coordinator listens only on 127.0.0.1:10787. The local invitation works on this computer. Use separate browser profiles for independent preferences. Stop both processes with Ctrl+C. Restarting the coordinator discards all rooms.

For the built preview, keep the coordinator running and replace the development server with `npm run build:preview` followed by `npm run preview`. The output is `out/preview`. The separate `npm run build` puts production assets in `dist`.

## Verification

The browser suite manages its own servers. Set `ROOMTONE_WEB_TEST_PORT=5274 ROOMTONE_WEB_ROOM_PORT=11787` to keep a preview on 5174 and 10787 available during testing. Its clients use fresh profiles, muted playback and generated tracks. The ordinary suite replaces input and tab capture at the browser boundary. It exercises the real local coordinator, signaling, WebRTC and post-gain audio graphs.

```sh
npm run typecheck
npm test
export PLAYWRIGHT_BROWSERS_PATH="$PWD/../../.tools/browsers"
npx playwright install webkit firefox
npm run e2e
```

Install desktop Google Chrome separately. The macOS Chrome visual baselines use 1280 × 800. For the installed Safari check, enable **Allow Remote Automation** in Safari's Developer settings. Start `npm run rooms` and `ROOMTONE_WEB_TEST=1 npm run dev` in separate terminals, then run `node --import tsx tests/safari-viewer.ts` from `apps/web`. It opens an isolated Safari WebDriver session on port 14731. For the combined real-tab test use `ROOMTONE_WEB_TAB=1 node --import tsx tests/safari-viewer.ts` with the same servers running. Set `ROOMTONE_WEB_RECOVERY=1` for the additional minimize and restore check. Set `ROOMTONE_WEB_GUEST=1` to open a Chrome invitation in Safari as a guest. The default makes Safari the host. The flags can be combined. Stop the servers afterward.

For the authorized real Chrome picker check, stop the servers first. This opt-in test requires BlackHole 2ch at 48 kHz on macOS and an unlocked desktop. It verifies the virtual audio sink before generating a tone. A temporary microphone permission exposes output labels in the fresh browser context. The fixture blocks all physical input and mutes playback. Chrome selects a uniquely named synthetic film tab.

```sh
ROOMTONE_WEB_TAB=1 npm run e2e -- tests/real-tab.pw.ts
```

To test a mixed room, build the desktop client from the repository root with `npm run build`. Then run the following from `apps/web`. It copies the build to a temporary directory, uses a private loopback coordinator and mocks native playback and checks permission denial, recovery, revocation and seeking. The desktop client accepts the full browser invitation link. The browser also accepts the desktop's `roomtone://join/` link.

```sh
ROOMTONE_WEB_DESKTOP=1 npm run e2e -- tests/mixed-client.pw.ts
```

To test interrupted media, use a machine with an active IPv4 interface. This opt-in Chrome run exposes local ICE addresses to the test harness and relays encrypted packets only on the same machine. It drops both directions for ten seconds in the first case and until ICE restarts in the second. Signaling stays connected.

```sh
ROOMTONE_WEB_UDP=1 npm run e2e -- tests/udp.pw.ts
```

### Local performance checks

From the browser app directory, run two independent muted Chrome processes with an ephemeral loopback coordinator. Both clients use synthetic cameras and microphones. The presenter shares a moving 1080p30 fixture with sound. The first command applies the five uplink phases. The second runs for one hour on the direct local path.

    ROOMTONE_CALL_SECONDS=120 node --import tsx tests/local-call.mjs
    ROOMTONE_WEB_UNSHAPED=1 ROOMTONE_CALL_SECONDS=3600 node --import tsx tests/local-call.mjs

To rehearse the two workflow browser engines on one Mac, install the viewer with `npx --no-install playwright install chromium --only-shell` and set `ROOMTONE_WEB_SHELL_VIEWER=1` for the local call. The presenter uses installed Google Chrome. The runner prints both browser versions.

Check the per-role summaries under out/runner-call or out/runner-direct. The runner reports decoded frames, gaps, pauses, missing video, post-gain audio and paired timing. Each repetition replaces its own output. These runs use one machine.

### Two computers on a private LAN

Use the same scoped source on both computers. Run the existing room coordinator in memory on a loopback port on the presenter. Use a verified SSH reverse tunnel to forward that loopback port to the viewer. Keep room creation and closure on the presenter. Send the bare invitation over the private connection into a fresh `RUNNER_TEMP/invite` file for each role. Remove the invitations after the call.

Set `ROOMTONE_TEST_SERVER` to the loopback HTTP origin, `ROOMTONE_CALL_SECONDS` to 120 for the first check and `ROOMTONE_WEB_LAN_PEER` to the other computer's private IPv4 address on each host. Install Playwright's Chromium headless shell for the viewer and set `ROOMTONE_WEB_SHELL_VIEWER=1` there. Run `node --import tsx tests/runner-call.ts presenter` and `node --import tsx tests/runner-call.ts viewer` from the respective `apps/web` directories. The two clients use ports 12774 and 12775. After checking both jobs, use 7200 seconds for the full run.

The media path uses direct UDP between the two machines, with the presenter's test relay pacing the uplink. Both runners verify the other computer is outside their own network interfaces. The viewer checks the selected UDP address and port of the presenter relay. The presenter checks its selected relay port and confirms that packets return from the expected Windows address. The default LAN relay port is 13776. Set `ROOMTONE_WEB_LAN_RELAY_PORT` to the same unused port on both hosts to change it. Chromium can omit the local address of a peer-reflexive candidate. The runner records only the protocol, candidate types and match results. Check `out/runner-lan` on each computer. A successful LAN test covers two computers on one network.

### Mac–Windows call on GitHub Actions

The [cross-platform workflow](../../.github/workflows/web-cross-platform-soak.yml) starts one macOS presenter and one Windows viewer in the same room. It uses two GitHub-hosted runners, Node 22.20.0, the root lockfile and Playwright. The presenter uses Google Chrome from the macOS image. The viewer uses Chromium headless shell. Both browsers use generated media and muted playback. This test exercises Roomtone's browser client with synthetic capture at the browser boundary.

Set the repository variable `ROOMTONE_TEST_SERVER` to an isolated HTTPS Roomtone coordinator supporting `/rooms`, `/join`, `/end` and `/signal` over WSS. Use separate storage. The helper rejects the configured production host, insecure URLs and absent settings. A direct IPv4 UDP path between runners is required. The browsers use STUN and the presenter's test relay must be selected by ICE. A blocked path fails the test. The workflow never switches to a local call to pass the check.

In **Actions → Roomtone web cross-platform call**, choose **Run workflow**. Start with 120 seconds to check the runners and the network. The default 7,200-second run uses the same five phases. Allow two concurrent runners and dispatch both jobs together. A rerun needs both jobs because the artifacts include the run attempt number.

| Phase | Presenter uplink | Two-hour duration |
| --- | --- | --- |
| Baseline | Uncapped | 20 min |
| First limit | 5.32 Mbps | 20 min |
| Second limit | 4.8 Mbps | 20 min |
| Constrained | 1.5 Mbps | 30 min |
| Recovery | Uncapped | 30 min |

The Windows runner creates a fresh key pair. The Mac encrypts the invitation using the public key. Only the encrypted invitation and public key pass through GitHub artifacts. The private key and host key stay on their respective runners. The presenter closes the room even on failure. The browser test submits the join request to the dedicated coordinator and connects directly for signaling. The local Pages proxy has a separate HTTPS integration test below.

The relay paces encrypted presenter packets and drops packets queued beyond 150 ms. Its selected port and returned packets are checked throughout the call. The Windows viewer measures the moving 1080p30 film, both incoming audio sources and the presenter's camera. The Mac measures the returning camera and voice. The viewer sets film gain to 30%. A camera paused by adaptation is recorded separately from an unexpected stall.

Download the two runner artifacts for `samples.jsonl` and `summary.json`. The presenter summary records each plan change with the active rate and estimated bandwidth. The viewer reports decoded heights and presentation gaps. The per-second records also include wall-clock sample times, negotiated codec, captured, encoded and sent frames, packet delays and receiver jitter-buffer counters. Compare timestamps on one machine. Different runners can have clock skew. Compare the phase counters, decoded heights, render gaps, freeze time, packets, losses and gain readings. The test flags missing audio, an unexpected film pause, a film presentation gap of at least 500 ms, stalled sources, disconnected peers, capture changes and failure to preserve gain. It requires at least 90% matched flashes and audio pulses and a p95 absolute offset of at most 100 ms. The summary describes the measured run. A partial sample file can help diagnose an early exit.

## Hosting

Before each deployment, choose the next version for both apps. Ask the owner if it is unclear. From the repository root, run `npm run version:deploy -- <major.minor.patch>` and commit the updated manifests. Both builds check the versions. Verify the web lobby and desktop preview against the release tag.

The [production web app](https://roomtone-web-9eu.pages.dev/) runs on Cloudflare Pages. From `apps/web` run `npx --yes wrangler@4.177.0 pages deploy --project-name roomtone-web --branch main` after building the production bundle. The [download site](https://roomtone-downloads.pages.dev/) has a separate deployment.

The separate Pages configuration uses `roomtone-web`, `dist`, `functions/api/[route].ts` and a `ROOMS` service binding to `roomtone-rooms`. Build from the repository root with `npm ci` and `npm --prefix apps/web run build`. Run `wrangler pages functions build --outdir out/functions` from `apps/web` to validate the proxy bundle locally.

To exercise the Pages bundle and the local room Worker together, run the following from `apps/web` after the production build. The local runtime uses an in-memory SQLite Durable Object. It checks the security headers, invitations, rotation, closure and independent rate limits for two simulated addresses. Two fresh Chrome sessions open the production bundle over loopback HTTPS and verify the invitation path and fragment. The test accepts the local certificate only in its temporary profiles and routes the expected WSS address to the local Worker. The browser test uses local ICE candidates. It disables mDNS address masking only in its temporary profiles because the isolated resolver blocks hostname lookup. The built app receives synthetic media at the capture boundary. The guest requests no inputs. The test checks decoded video, the production post-gain meters, sender mute, unmute and track cleanup.

```sh
npx --yes --package=wrangler@4.177.0 -c 'wrangler pages functions build --outdir out/functions'
npx --yes --package=wrangler@4.177.0 -c 'node --import tsx tests/pages-runtime.mjs "$(command -v wrangler)"'
```

The same-origin JSON POST routes allow create, join, rotate, end and version checks. The lobby sends the client version to `/api/version` without an invitation. The proxy checks the origin, caps the body at 4 KiB, forwards the Cloudflare client address and disables caching. The browser constructs the trusted WSS endpoint and authenticates in its first message. The invitation fragment stays in the browser. The room service uses direct WebRTC and STUN. Networks requiring a relay may fail.

Before a separately approved deployment, verify the Pages binding and client address handling against an isolated coordinator. Test direct navigation to `/join`, the static security headers, two independent networks, room rotation and closure. Check that the release bundle excludes test hooks and local endpoints. Keep production credentials outside the web build. To roll back, restore the previous Pages deployment.
