# Roomtone desktop guide

Roomtone lets two to five people talk, share a screen and listen to a movie together. Each person can control the volume of each incoming microphone or stream separately. This guide describes the current source build. Everyone in the call needs a compatible desktop client.

## Join or host a call

1. Enter a display name. Choose the output for your headphones or speakers. Preview the microphone and camera or test the speaker before joining. You can listen with both inputs off. An active preview carries into the call.
2. Select **Create a room** and use **Copy invite**, or open a Roomtone invitation and select **Join room**. You can also paste a link or code. Keep the link private. Anyone with a valid invitation can join while a seat is available.
3. Select **Leave** and confirm with the red door icon. Select **X** or press **Escape** to stay. The host can use **Call settings → Replace invite** to invalidate the previous link or **End room** to disconnect everyone. Invitations expire after 24 hours. An empty room expires after about 15 minutes.

## Watch a movie together

1. Select **Share screen** and choose a window or display. On macOS and Windows, **Share sound** starts checked and remembers your last choice. Clear it to start muted and choose sound later.
2. Select **Start sharing**. Use the speaker icon next to **Stop sharing** to mute or unmute the stream independently of your microphone. Each viewer can hover over the stream and open **⋯** to adjust their own volume.
3. On Windows 11, choose **Entire screen** to show the whole monitor, including the taskbar and any windows you switch to. Leave **Share sound** checked and select **Start sharing**. With the native helper, Roomtone shares system audio from other apps and excludes the call. Notifications and other players can still be heard, even when you share one window. To show only the player, choose its window instead. If the display looks blank, stop sharing, check the monitor preview and select it again.
   - On Windows 10, or if the native helper is missing, choose **Share tab audio** in Chrome or Edge. Select the playing tab, enable its audio and keep the page open. Unmuting opens a fresh browser prompt. Press **F11** in the browser before using the player’s fullscreen button.
4. On macOS, Roomtone shares system audio while excluding the call. If prompted, allow **Screen & System Audio Recording** for Roomtone or Electron and reopen the app. Linux presenters can share video.
5. **Stop sharing** ends the video and stream audio. The rings around the microphone and stream buttons respond to the sound you're sending.

On the viewer’s computer, hover over the shared screen and select **Fullscreen**. Press **Escape** to return to the call. If the connection drops, keep the call open while Roomtone reconnects. If the room shows **connected** but video or audio is still missing, try another network. Roomtone uses a direct connection between participants.

## Remote play and pause

Presenters and viewers can use Roomtone on macOS, Windows or Linux. The presenter needs the current native helper and a player that supports system media controls. Start the movie before sharing.

- **macOS** requests Accessibility permission when you start sharing with playback control enabled. If macOS blocks access, choose **Open Settings** in the error banner. Allow the app identified by macOS, then use the shield on your share to retry. For local builds, Electron.app is in `node_modules/electron/dist`. A packaged installation uses Roomtone.
- **Windows** checks the current Windows media session for Play/Pause support.
- **Linux** checks the session bus for a controllable MPRIS player. It prefers a playing session, then a paused session.

| Action | What happens |
|---|---|
| Manage access | **Allow viewers to play or pause** starts checked in the screen picker. Starting the share requests playback access on the presenter’s computer. If access succeeds, viewers and late arrivals can control the player. If denied, screen sharing continues. Click the shield beside **Fullscreen** and select **Enable playback control** to retry. |
| Use Space | With Roomtone focused, press **Space** to toggle playback. Presenters can control their own player even when viewer access is off. This works in fullscreen and with a button or field focused. During leave confirmation, Space activates the focused choice. |
| Choose a share | When several shares are visible, select the intended tile or enter fullscreen. The selected share receives the shortcut. |
| Use the mouse | Hover over a share or focus its controls. The button next to **Fullscreen** shows a play icon when you have access and a lock otherwise. |
| Revoke access | Hover over the stream and click the shield beside **Fullscreen**. Select a viewer’s shield to revoke or restore access. Grants expire when the share stops. Closing the floating window preserves access. |

While a share is active, Space is reserved for playback. Use Enter to activate a focused button. Roomtone ignores held-key repeats, modified shortcuts and text composition. The presenter checks the sender, active share and grant before issuing a viewer’s media command. Duplicate requests are discarded.

**Viewer feedback** appears over the shared video for about 350 ms. A triangle means play, bars mean pause, and the combined symbol means a toggle was sent without a confirmed state. When access is locked, Space or a click on the lock shows local instructions to ask the presenter. Roomtone sends no access request. Guidance and playback errors stay visible for about 2.5 seconds. Reduced-motion mode keeps the feedback still.

**Presenter feedback** shows a large play triangle over the requesting viewer’s camera tile for about 350 ms. If their camera is off, it appears over their initial. In floating and fullscreen PiP, the animation overlays the current speaker’s video. The triangle confirms a request was sent. macOS chooses the active media player and may target a different app or browser tab. It may also require permission under **System Settings → Privacy & Security → Accessibility**.

## Picture-in-picture

- **Presenter’s floating window** opens automatically when you share a browser window or an entire display and switch away from Roomtone or minimize it. It stays hidden whenever Roomtone is focused. While away, it shows the active remote speaker, or the last speaker during silence. If their camera is off, you see their initial. Drag the window to move it.
- **X** closes the floating window for the current share. Use the picture-in-picture icon next to **Share screen** in the call controls to enable it again. A new share starts with PiP enabled. Returning to Roomtone hides the floating window. Stopping the share or leaving closes it.
- **Fullscreen speaker tile** stays inside Roomtone when you fullscreen a presentation. Drag it to move it or use its corner grip to resize it. With the tile focused, use the arrow keys to move it and plus or minus to resize.

**Full-display sharing can include the floating window**, including the speaker’s image, name and playback notices. Close it with X or disable PiP before switching apps if you want to keep those details private. Sharing just the browser window limits the capture to that window.

## Audio and video controls

- Use the arrow beside the microphone to choose one input and your call output. Use the camera arrow to switch cameras. These menus work while the devices are active.
- Your camera preview and your own tile are mirrored. Other participants see your camera in its original orientation, including in picture-in-picture.
- Hover over a participant or stream and choose **⋯** to adjust its volume. For incoming sound, you can mute the source or route it to a different output. Your listening choices apply only to you.
- Open **Audio devices** beside the microphone and use the speaker button next to **Output** to silence your own audio. The stream sound button beside **Stop sharing** controls what viewers hear.
- **Change layout** offers Auto, Grid, Sidebar and Spotlight. Auto uses the grid for conversation and gives the presentation more room during sharing.
- **Call settings → Video quality** offers 480p or 720p cameras, 480p, 720p or 1080p screen sharing, and 15, 24, 30 or 60 FPS. The frame-rate selection applies to both camera and screen. Defaults are 720p camera, 1080p screen, 30 FPS and automatic adjustment.
- **Adjust quality to connection** works independently for each viewer. Roomtone prioritizes audio and the shared screen, then reduces or pauses the camera. It can lower the screen resolution and frame rate or pause video when bandwidth is very limited. If video encoding repeatedly hits the CPU limit, Roomtone temporarily caps screen sharing at 720p, camera at 480p and video at 15 FPS.

Roomtone remembers your name, device choices, layout, video settings, speaker mute and source gains locally. If a device disappears, it can fall back to another available choice. Invitations and playback grants stay out of saved preferences.

## Connection and troubleshooting

Open **Call settings → Diagnostics**. **Copy logs** copies all saved events and errors from the past seven days, including earlier sessions. **Export logs** saves the same history as a text file in Downloads and reveals it in Finder or File Explorer. Each startup records the OS version, kernel, architecture, Roomtone and Electron versions. On macOS and Windows, look for the **os build** entry for the system build and, on Windows, the release and patch number. Roomtone filters invitation links and credentials before saving. Review the text before sharing it.

New calls use the Cloudflare room coordinator and direct WebRTC links between participants. The presenter sends a separate stream to each viewer. A limited upload can affect everyone. For three people, 1080p at 30 FPS with 480p cameras is a useful starting point. If a pair cannot connect directly, try another network. There’s currently no media relay.

If a viewer can’t control playback, check the presenter’s error banner and the playback shield. For a terminal launch, look for lines beginning with `[roomtone:playback]` to see the permission check and command outcome. If the wrong player responds, stop other active media and bring the intended browser player forward. If a camera, microphone or share is missing, check OS permissions and reconnect the device or refresh the picker.

See the [deployment and launch guide](../deploy/cloudflare/README.md) for running the desktop build and the [engineering handoff](../HANDOFF.md) for tests and platform verification. Automated playback tests use mocked commands and silent synthetic media.
