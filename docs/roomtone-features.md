# Roomtone desktop guide

Roomtone lets two to five people talk, share a screen and listen to a movie together. Each person can control the volume of each incoming microphone or application separately. This guide describes the current source build. Everyone in the call needs a compatible desktop client.

## Join or host a call

1. Enter a display name. Choose the output for your headphones or speakers. Preview the microphone and camera or test the speaker before joining. You can listen with both inputs off. An active preview carries into the call.
2. Select **Create a room** and use **Copy invite**, or open a Roomtone invitation and select **Join room**. You can also paste a link or code. Keep the link private. Anyone with a valid invitation can join while a seat is available.
3. Use **Leave** to disconnect yourself. The host can use **Call settings → Replace invite** to invalidate the previous link or **End room** to disconnect everyone. Invitations expire after 24 hours. An empty room expires after about 15 minutes.

## Watch a movie together

1. Open the movie in your usual browser. In Roomtone, select **Share screen**, choose the browser window or display, then select **Start sharing**. Refresh the picker if your window is missing.
2. Start playback and open **Sources → App audio**. Choose the application producing sound and select **Share app audio**. Screen sharing carries video. Application audio is a separate source, so you can adjust it without changing your microphone.
3. Keep the movie player active on the presenter’s computer. All viewers see the original player through the shared screen. Roomtone groups the screen and app audio for synchronization. Actual timing depends on the network, devices and player.
4. Use **Stop sharing** to end the screen video. Independently added app audio continues until you remove it or use **Stop all**. Whole-system audio capture is disabled while isolation from the call is under verification.

## Remote play and pause

Presenters and viewers can use Roomtone on macOS, Windows or Linux. The presenter needs the current native helper and a player that supports system media controls. Start the movie before sharing.

- **macOS** requests Accessibility permission when you start sharing with playback control enabled. If macOS blocks access, choose **Open Settings** in the error banner. Allow the app identified by macOS, then use the shield on your share to retry. For local builds, Electron.app is in `node_modules/electron/dist`. A packaged installation uses Roomtone.
- **Windows** checks the current Windows media session for Play/Pause support.
- **Linux** checks the session bus for a controllable MPRIS player. It prefers a playing session, then a paused session.

| Action | What happens |
|---|---|
| Manage access | **Allow viewers to play or pause** starts checked in the screen picker. Starting the share requests playback access on the presenter’s computer. If access succeeds, viewers and late arrivals can control the player. If denied, screen sharing continues. Click the shield beside **Fullscreen** and select **Enable playback control** to retry. |
| Use Space | With Roomtone focused, press **Space** anywhere in the call to toggle the remote share. This works in fullscreen and with a button, field or dialog focused. |
| Choose a share | When several shares are visible, select the intended tile or enter fullscreen. The selected share receives the shortcut. |
| Use the mouse | Hover over a share or focus its controls. The button next to **Fullscreen** shows a play icon when you have access and a lock otherwise. |
| Revoke access | Click the shield beside **Fullscreen** or open **Sources → Playback control**. Select a viewer’s shield to revoke or restore access. Grants expire when the share stops. Closing the floating window preserves access. |

While a remote share is active, Space is reserved for playback. Use Enter to activate a focused button. Roomtone ignores held-key repeats, modified shortcuts and text composition. The presenter checks the sender, active share and grant before issuing a single media command. Duplicate requests are discarded.

**Viewer feedback** appears over the shared video for about 350 ms. A triangle means play, bars mean pause, and the combined symbol means a toggle was sent without a confirmed state. When access is locked, Space or a click on the lock shows local instructions to ask the presenter. Roomtone sends no access request. Guidance and playback errors stay visible for about 2.5 seconds. Reduced-motion mode keeps the feedback still.

**Presenter feedback** shows a large play triangle over the requesting viewer’s camera tile for about 350 ms. If their camera is off, it appears over their initial. In the background, the floating window briefly shows that viewer and the same animation, then returns to the speaker. The triangle confirms a request was sent. macOS chooses the active media player and may target a different app or browser tab. It may also require permission under **System Settings → Privacy & Security → Accessibility**.

## Picture-in-picture

- **Presenter’s floating window** opens automatically when you share a browser window or an entire display and switch away from Roomtone or minimize it. It stays hidden whenever Roomtone is focused. While away, it shows the active remote speaker, or the last speaker during silence. If their camera is off, you see their initial. Drag the window to move it.
- **X** closes the floating window for the current share. Use the picture-in-picture icon next to **Share screen** in the call controls to enable it again. A new share starts with PiP enabled. Returning to Roomtone hides the floating window. Stopping the share or leaving closes it.
- **Fullscreen speaker tile** stays inside Roomtone when you fullscreen a presentation. Drag it to move it or use its corner grip to resize it. With the tile focused, use the arrow keys to move it and plus or minus to resize.

**Full-display sharing can include the floating window**, including the speaker’s image, name and playback notices. Close it with X or disable PiP before switching apps if you want to keep those details private. Sharing just the browser window limits the capture to that window.

## Audio and video controls

- **Sources** controls what you send. Add microphones, switch inputs, adjust their gain, mute individual sources or remove them. Use the microphone button to mute all microphones together. The camera button starts or stops your camera.
- **Audio** controls what you hear. Set a default output, mute or adjust each incoming source independently, or route one source to another device. The speaker button silences your own output. Your listening choices do not change anyone else’s mix.
- **Change layout** offers Auto, Grid, Sidebar and Spotlight. Auto uses the grid for conversation and gives the presentation more room during sharing.
- **Call settings → Video quality** offers 480p or 720p cameras, 480p, 720p or 1080p screen sharing, and 15, 24, 30 or 60 FPS. The frame-rate selection applies to both camera and screen. Defaults are 720p camera, 1080p screen, 30 FPS and automatic adjustment.
- **Adjust quality to connection** works independently for each viewer. Roomtone prioritizes audio and the shared screen, then reduces or pauses the camera. It can lower the screen resolution and frame rate or pause video when bandwidth is very limited. A slower viewer can receive a lower-quality stream while the other viewers keep full quality.

Roomtone remembers your name, device choices, layout, video settings, speaker mute and source gains locally. If a device disappears, it can fall back to another available choice. Invitations and playback grants stay out of saved preferences.

## Connection and troubleshooting

New calls use the Cloudflare room coordinator and direct WebRTC links between participants. The presenter sends a separate stream to each viewer. A limited upload can affect everyone. For three people, 1080p at 30 FPS with 480p cameras is a useful starting point. If a pair cannot connect directly, try another network. There’s currently no media relay.

If a viewer can’t control playback, check the presenter’s error banner and the playback shield. For a terminal launch, look for lines beginning with `[roomtone:playback]` to see the permission check and command outcome. If the wrong player responds, stop other active media and bring the intended browser player forward. If a camera, microphone or share is missing, check OS permissions and reconnect the device or refresh the picker.

See the [deployment and launch guide](../deploy/cloudflare/README.md) for running the desktop build and the [engineering handoff](../HANDOFF.md) for tests and platform verification. Automated playback tests use mocked commands and silent synthetic media.
