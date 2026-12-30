# Roomtone remote calls

The room API and WebSocket coordinator run on Cloudflare Workers. New Roomtone clients use direct WebRTC between each pair of participants. Each participant needs a compatible desktop build configured for this same room API. The Mac used to deploy it can be offline.

The client creates and joins a room with `transport: "p2p"`. The existing SQLite Durable Object admits up to five participants and relays offers, answers, ICE candidates and source metadata on `/signal`. The client sends its short-lived session token in the first WebSocket message. Heartbeats renew the seat, a dropped socket can reconnect for up to a minute and ending a room closes all its sockets. Invitations remain private and expire after 24 hours. Old clients can still create LiveKit rooms with the original API. Clients in one room must use the same transport.

Remote peers use [free Cloudflare STUN](https://developers.cloudflare.com/realtime/turn/faq/) at `stun:stun.cloudflare.com:3478`. There is no TURN fallback. Direct peers can learn one another's network addresses. If a pair cannot connect, try another network. P2P calls consume no LiveKit media quota. Each sender uploads one copy per other participant. With three people and a 1080p30 share, allow roughly 20 Mbps of stable upload on the sharing computer.

Under **Call settings → Video quality**, select 480p or 720p for cameras, up to 1080p for the screen and 15, 24, 30 or 60 FPS. Actual output depends on the source, encoder and link. Automatic adjustment protects audio and lowers camera resolution first. It can reduce frame rate and screen resolution before pausing the camera and then the screen for a slow viewer. Roomtone pairs the screen with its soundtrack for WebRTC synchronization. **Stop sharing** ends both tracks. See the [feature guide](../../docs/roomtone-features.md) for platform differences.

## Client compatibility

The desktop and web clients send `X-Roomtone-Version` on lobby checks, room creation and joining. The Pages proxy forwards it. A JSON POST with body `{}` to `/version` or the web proxy `/api/version` returns the configured `latestVersion` and `minimumVersion` without caching. Both settings are optional stable `major.minor.patch` versions. Set `ROOMTONE_LATEST_VERSION` to an available release to offer optional updates. Leave `ROOMTONE_MINIMUM_VERSION` unset for normal backward compatibility. A configured minimum rejects missing, malformed and older versions with HTTP 409 before allocating a room or seat. The header is a compatibility hint and can be spoofed. Existing signaling, room closure and invitation rotation remain available.

Deploy the Worker and web proxy before enabling offers. Verify the release on every channel, including Store certification, and set the latest version in the Worker's `[vars]` configuration or the Node environment. For a breaking change, set the minimum to the oldest compatible version at or below latest. The same minimum applies to every client, including legacy callers. Verify the policy and admission with a temporary test room. Restore the previous settings or remove the variables and redeploy to roll back. A minimum blocks admission only. Installation requires user approval. See [update instructions](../../docs/roomtone-features.md#update-roomtone).

## Deployment

- [Room API and invitation page](https://roomtone-rooms.desktop-call.workers.dev/join)
- [Cloudflare Worker](https://dash.cloudflare.com/7b6e3e57197d93f06aacd2687736e961/workers/services/view/roomtone-rooms/production) and [workers.dev subdomain](https://dash.cloudflare.com/7b6e3e57197d93f06aacd2687736e961/workers/subdomain)
- [LiveKit stream-app](https://cloud.livekit.io/projects/p_2mcq1z4fznk/overview), [room settings](https://cloud.livekit.io/projects/p_2mcq1z4fznk/settings), [API keys](https://cloud.livekit.io/projects/p_2mcq1z4fznk/settings/keys) and [usage](https://cloud.livekit.io/projects/p_2mcq1z4fznk/usage)
- [Worker configuration](wrangler.toml), [public endpoints](remote.json), [Worker adapter](worker.ts) and [shared room logic](../../services/rooms/service.ts)

The free deployment uses the `desktop-call.workers.dev` subdomain, Worker `roomtone-rooms` and SQLite Durable Object `RoomStore` bound as `ROOMS`. Preview URLs are disabled. The LiveKit project data region is EU (Frankfurt). Automatic room creation is disabled. See [Workers Free limits](https://developers.cloudflare.com/durable-objects/platform/pricing/) and [LiveKit Build limits](https://docs.livekit.io/deploy/admin/quotas-and-limits/).

## Launch and verify

From the repository root with Node 22.20.0 and the installed dependencies run these commands.

```sh
npm run build
npm start
```

Enter a name, create a room and copy the invitation. The link opens the invitation page or can be pasted into the desktop app. The invite is a private bearer credential. Both `npm start` and packaged builds default to the URL in `remote.json`. Set `ROOMTONE_PACKAGE_SERVER` at build time or `ROOMTONE_SERVER` at launch to override it. The separate `npm run dev` command starts a local coordinator. Use `npm run start:remote` to explicitly select the hosted service even when your shell has a local override.

Run `npm run test:remote` for the silent hosted check. It builds the app, creates a temporary hosted room, joins two muted Electron clients with isolated profiles, checks direct ICE paths, synthetic video and four distinct audio signals, closes the room and verifies that the closed invitation returns HTTP 404. Use `npm run e2e` for the isolated local suite. Set `ROOMTONE_TEST_UDP=1` to include a local UDP bottleneck test on a machine with a non-loopback IPv4 interface.

## Maintenance

The Worker stores `LIVEKIT_URL`, `LIVEKIT_API_KEY` and `LIVEKIT_API_SECRET` as encrypted secrets. The dedicated LiveKit key was issued through the official CLI for `Roomtone Cloudflare Worker`. The CLI stores the local copy in `~/.livekit/cli-config.yaml` on the deployment Mac. Wrangler OAuth uses macOS Keychain. Keep credential values, invitation codes, tokens and host keys out of Git and logs.

For an existing deployment, use Wrangler 4.177.0 from the project root. With the approved Cloudflare account signed in, inspect the current deployment and use the same configuration to publish updates. Existing secrets are retained.

```sh
npx --yes wrangler@4.177.0 deployments list --config deploy/cloudflare/wrangler.toml
npx --yes wrangler@4.177.0 secret list --config deploy/cloudflare/wrangler.toml
npx --yes wrangler@4.177.0 deploy --dry-run --config deploy/cloudflare/wrangler.toml
npx --yes wrangler@4.177.0 deploy --config deploy/cloudflare/wrangler.toml
npm run test:remote
```

For a fresh deployment or key rotation, supply the three LiveKit values using [Wrangler encrypted secrets](https://developers.cloudflare.com/workers/configuration/secrets/) with `--secrets-file /dev/stdin` and a JSON object piped from a trusted credential source. Verify the new deployment before revoking a previous key.
