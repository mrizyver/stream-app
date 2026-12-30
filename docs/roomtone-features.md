# Roomtone desktop guide

Roomtone lets two to five people watch a film together and talk without accounts. Each viewer can adjust the film and each friend's voice separately. This guide covers the desktop and browser source as of 28 December 2026. The v0.1.0 download uses LiveKit and predates remote playback control. Current clients use direct WebRTC calls. Everyone in a room needs the same transport.

For the browser experience, see [what a browser can do](#using-roomtone-from-a-link).

## Permissions on macOS and Windows

On first launch, Roomtone explains microphone, camera, screen sharing, shared audio and playback control in order. Choose **Grant** to request access or **Open settings** to review a blocked permission. Use **Skip** for one step or **Skip all** to go straight to the preview. Roomtone explains a skipped permission when you first use the feature.

Open the settings gear in the preview or **Call settings → Permissions**. Hover over an icon or focus it with Tab to read its status. A green check means granted, a red cross means blocked or restricted, and an amber dash means access has yet to be granted. A question mark means the app needs a settings check or a choice when sharing. A gray dash means no separate permission is needed.

On macOS, allow screen and audio recording under **Privacy & Security → Screen & System Audio Recording** and playback control under **Accessibility**. Restart Roomtone if macOS asks. Roomtone checks system audio when capture starts. On Windows, enable camera and microphone access for desktop apps. Windows uses its active media session for playback and may ask you to select a browser tab for sound.

## Update Roomtone

The lobby checks for updates when you open it and when you leave a call. Choose **Later** for an optional update. If the room service requires a newer version, the lobby shows the steps for your device and disables room creation and joining. An ongoing call can continue.

- **Mac and Windows direct downloads**. Select **Download update**. Roomtone verifies the release signature, file size and checksum. After verification, choose **Quit and open DMG** on Mac or **Quit and run installer** on Windows. On Mac, drag Roomtone into Applications and choose **Replace**. On Windows, follow the installer prompts. Reopen Roomtone. Builds without the update key open the download page for manual installation.
- **Microsoft Store**. Select **Open Microsoft Store** and approve the update there. The Store manages installation.
- **Browser**. Choose **Reload Roomtone** to load the latest web version. The link keeps its invitation.
- **Ubuntu and Fedora**. Open the download page and install the new package manually.

## Join or host a call

1. Enter a display name. Choose the output for your headphones or speakers. Preview the microphone and camera or test the speaker before joining. You can listen with both inputs off. An active preview carries into the call.
2. Select **Create a room** and use **Copy invite**. Guests can open either invitation link and choose **Open desktop app**, **Open in browser** or **Download desktop app**. Choose **Join room** in the preview. You can also paste the full link or code into either client. Keep the link private. Anyone with a valid invitation can join while a seat is available.
3. Select **Leave** and confirm with the red door icon. Select **X** or press **Escape** to stay. The host can use **Call settings → Replace invite** to invalidate the previous link for new joins or **End room** to disconnect everyone. Leaving clears the host controls. Rejoining by invitation gives you a guest seat. Invitations expire after 24 hours. An empty room expires after about 15 minutes.

## Watch a movie together

1. Select **Share screen** and choose a window or display from the previews. Use **Refresh sources** if a window is missing. Each person can share one screen or window alongside their camera. On macOS and Windows, **Share sound** starts checked and remembers your last choice. Clear it to start muted.
2. Select **Start sharing**. Use the speaker icon next to **Stop sharing** to mute or unmute the stream independently of your microphone. Muting stops sound capture. Unmuting restarts it and keeps each viewer's mix. Each viewer can hover over the stream and open **⋯** to adjust their own volume.
3. On Windows 11, choose **Entire screen** to show the whole monitor, including the taskbar and any windows you switch to. Leave **Share sound** checked and select **Start sharing**. With the native helper, Roomtone shares system audio from other apps and excludes the call. Notifications and other players can still be heard, even when you share one window. To show only the player, choose its window instead. If the display looks blank, stop sharing, check the monitor preview and select it again.
   - On Windows 10, or if the native helper is missing, Roomtone opens a page in your default browser. In Chrome or Edge, choose **Share tab audio**, select the playing tab, enable its audio and keep the page open. Unmuting opens a fresh browser prompt. Press **F11** in the browser before using the player’s fullscreen button.
4. On macOS, Roomtone captures audio from other apps and excludes its own call audio. Selecting a window limits the picture. Other players and notifications may still be audible. If prompted, allow **Screen & System Audio Recording** for Roomtone or Electron and reopen the app. Linux presenters can share video. The desktop app disables **Share sound** on Linux.
5. **Stop sharing** ends the video and stream audio. The rings around the microphone and stream buttons respond to the sound you're sending.

On the viewer’s computer, hover over the shared screen and select **Fullscreen**. Press **Escape** to return to the call. Roomtone pairs the screen and its soundtrack for synchronization. Each viewer can still adjust them independently of the voices. The current picker offers one soundtrack per share and has no separate app-audio selector.

## Seeking in a shared Chrome window

In the macOS and Windows desktop builds, share the Chrome window and keep the video focused. Viewers with playback access can press **←** or **→** in Roomtone or use the arrow buttons beside **Play/Pause**. The presenter can use the same controls without granting viewer access. If Roomtone has focus on the presenter’s computer, it shows a hint to focus the shared video and skips the key.

Roomtone checks the shared window, its title and the focused player before sending one ordinary arrow press. If the check fails, click the player’s Play/Pause control and leave Chrome in front. The player decides whether to seek and how far. The direction animation means Roomtone sent a key. Check the player’s time to verify the result.

Seeking requires a supported window share and a compatible desktop presenter. Chrome sometimes exposes only the page as focused, even after you click a video. In that case Roomtone skips the arrow. This happened with the Rezka player on Windows. If Windows has no active media session, the presenter can grant seeking alone for a Chrome window. Whole-display shares, older clients and Linux retain their existing Play/Pause behavior. Browser viewers can also use **<** and **>** for seeking. When someone shares from the web, the presenter controls playback in the film tab.

## Remote play and pause

Presenters can use the desktop app on macOS, Windows or Linux. Viewers can use Roomtone on desktop or in a browser. The presenter needs the current native helper and a player that supports system media controls. Start the movie before sharing.

- **macOS** requests Accessibility permission when you start sharing with playback control enabled. If macOS blocks access, choose **Open Settings** in the error banner. Allow the app identified by macOS, then use the shield on your share to retry. For local builds, Electron.app is in `node_modules/electron/dist`. A packaged installation uses Roomtone.
- **Windows** checks the current Windows media session for Play/Pause support. This requires the helper built with MSVC and the Windows SDK.
- **Linux** checks the session bus for a controllable MPRIS player. It prefers a playing session, then a paused session.

| Action | What happens |
|---|---|
| Manage access | The screen picker’s playback checkbox starts checked. For supported window shares it includes seeking. Starting the share requests playback access on the presenter’s computer. If access succeeds, viewers and late arrivals can control the player. If denied, screen sharing continues. Click the shield beside **Fullscreen** and select **Enable playback control** to retry. |
| Use Space | With Roomtone focused, press **Space** to toggle playback. Presenters can control their own player even when viewer access is off. This works in fullscreen and with a button or field focused. During leave confirmation, Space activates the focused choice. |
| Choose a share | Space and the arrow keys target the fullscreen share first, then the selected tile, then your own share or a single remote share. If several remote shares are visible and none is selected, choose a tile first. Arrow keys keep their normal behavior in fields, sliders, menus, dialogs and the focused speaker window. |
| Use the mouse | Hover over a share or focus its controls. The three buttons in the center control backward seeking, Play/Pause and forward seeking. Hover over a disabled button or focus it with Tab to see what the presenter can do. |
| Revoke access | Hover over the stream and click the shield beside **Fullscreen**. Select a viewer’s shield to revoke or restore access. Grants expire when the share stops. Closing the floating window preserves access. |

In a browser, Space and the seek keys leave text fields, sliders and menus alone. In the desktop app, Space is reserved for playback during a share. Use Enter to activate a focused button. Roomtone ignores held-key repeats, modified shortcuts and text composition. The presenter checks the sender, active share and grant before issuing a viewer’s media command. If the reply is delayed, compatible clients retry the same request once. The presenter returns the cached result for a duplicate and sends only one media command.

**Viewer feedback** shows a combined play/pause symbol for about 350 ms when the helper sends a toggle. The player’s resulting state is unknown. When access is unavailable, the controls explain whether the presenter needs to grant access, change system settings or share from the desktop app. Roomtone sends no access request. Guidance and playback errors stay visible for about 2.5 seconds. Reduced-motion mode keeps the feedback still.

**Presenter feedback** shows a large play triangle over the requesting viewer’s camera tile for about 350 ms. If their camera is off, it appears over their initial. In floating and fullscreen PiP, the animation overlays the current speaker’s video. The triangle confirms a request was sent. macOS chooses the active media player and may target a different app or browser tab. It may also require permission under **System Settings → Privacy & Security → Accessibility**.

## Picture-in-picture

- **Presenter’s floating window** opens automatically when you share a window or an entire display and switch away from Roomtone or minimize it. It stays hidden whenever Roomtone is focused. While away, it shows the active remote speaker, or the last speaker during silence. If their camera is off, you see their initial. Drag the window to move it.
- **X** closes the floating window for the current share. Use the picture-in-picture icon next to **Share screen** in the call controls to enable it again. A new share starts with PiP enabled. Returning to Roomtone hides the floating window. Stopping the share or leaving closes it.
- **Fullscreen speaker tile** stays inside Roomtone when you fullscreen a presentation. Press X to hide it until you enter fullscreen again. With the tile focused, use the arrow keys to move it and plus or minus to resize.
- The presenter’s floating window keeps your camera and microphone buttons visible below the video. In fullscreen, move the pointer over the video to show the bottom bar. Playback controls sit in the center, with camera, microphone, stream audio and exit controls to the right. The bar stays above the speaker tile and fades after three seconds of inactivity unless you hover over it, focus a control or open a menu.
- Hover over either preview to show the resize grip and close button. Drag the preview to move it. Click the upper-left grip to cycle through sizes or drag it to resize. Roomtone remembers the position and size of each preview separately.

**Full-display sharing can include the floating window**, including the speaker’s image, name and playback notices. Close it with X or disable PiP before switching apps if you want to keep those details private. Sharing just the browser window limits the capture to that window.

## Audio and video controls

- Use the arrow beside the microphone to choose one input and your call output. The slider below the active microphone controls how loud you sound to everyone else. Roomtone remembers the level for each microphone and requests echo cancellation and noise suppression. Use the camera arrow to switch cameras. You can switch microphones while muted.
- Your camera preview and your own tile are mirrored. Your tile shows your name, and the preview and tile use your initial when the camera is off. Other participants see your camera in its original orientation, including in picture-in-picture.
- Hover over a participant or stream and choose **⋯** to adjust its volume. For incoming sound, you can mute the source or route it to a different output. Your listening choices apply only to you.
- Open **Audio devices** beside the microphone and use the speaker button next to **Output** to silence your own audio. The stream sound button beside **Stop sharing** controls what viewers hear.
- **Change layout** offers Auto, Grid, Sidebar and Spotlight. Auto uses the grid for conversation and gives the presentation more room during sharing.
- **Call settings → Video quality** offers 480p or 720p cameras, 480p, 720p or 1080p screen sharing, and 15, 24, 30 or 60 FPS. The frame-rate selection applies to both camera and screen. Defaults are 720p camera, 1080p screen, 30 FPS and automatic adjustment.
- **Adjust quality to connection** works independently for each viewer. Roomtone keeps audio active, lowers camera resolution first, then reduces frame rate and screen resolution. On a constrained link it can send a small picture at 5 FPS to help WebRTC measure recovery. If a camera-only link stalls at the microphone bitrate, Roomtone periodically tries that small picture again. Each bandwidth upgrade requires three consecutive two-second samples with at least 15% spare capacity for the next quality level.
- When screen encoding falls behind, Roomtone first reduces the presenter’s camera to 480p at 15 FPS. If the overload continues, it temporarily caps screen sharing at 720p and 15 FPS. The screen encoder prefers H.264 profiles that the system reports as efficient and uses normal WebRTC negotiation when those profiles are unavailable.

Roomtone remembers your name, device choices, layout, video settings, speaker mute, share sound and outgoing microphone levels locally. If a device disappears, it can fall back to another available choice. Incoming volume, mute and output overrides stay with the current call through sender mute and reconnect. Invitations and playback grants stay out of saved preferences.

## Connection and troubleshooting

Open **Call settings → Diagnostics**. **Copy logs** copies all saved events and errors from the past seven days, including earlier sessions. **Export logs** saves the same history as a text file in Downloads and reveals it in Finder or File Explorer. Each startup records the OS version, kernel, architecture, Roomtone and Electron versions. On macOS and Windows, look for the **os build** entry for the system build and, on Windows, the release and patch number. Roomtone filters invitation links and credentials before saving. Review the text before sharing it.

New calls use the Cloudflare room coordinator and direct WebRTC links between participants. The presenter sends a separate stream to each viewer. A limited upload can affect everyone. For three people, 1080p at 30 FPS with 480p cameras is a useful starting point. Keep the call open during a disconnect. Roomtone retries signaling for about 50 seconds and can preserve healthy media for 10 seconds during a brief interruption. For a failed media link it retries ICE twice, rebuilds the connection and refreshes the room roster if the peer fails to answer. Diagnostics record transport recovery and the first decoded video frame separately. If a pair cannot connect directly, try another network. There’s currently no media relay.

If a viewer can’t control playback, check the presenter’s error banner and the playback shield. For a terminal launch, look for lines beginning with `[roomtone:playback]` to see the permission check and command outcome. If the wrong player responds, stop other active media and bring the intended browser player forward. If a camera, microphone or share is missing, check OS permissions and reconnect the device or refresh the picker.

See the [deployment and launch guide](../deploy/cloudflare/README.md) for running the desktop build. For local checks, see [Run locally](../README.md#run-locally). Automated playback tests use mocked commands and silent synthetic media.

## Using Roomtone from a link

The [browser client](../apps/web/README.md) supports calls and independent film and voice levels. The simplest flow is for the host to open Roomtone, create a room and share the film's browser tab with audio. Friends open the invitation, choose **Open in browser**, enter a name and select **Join room**. They can listen with their cameras and microphones off. The host needs a browser that can capture the chosen tab's audio. Viewers only need to receive the tracks.

Both invitation pages offer the same choices. The download link opens the installer site without the invitation code.

### Features that carry over

| Feature | Browser behavior |
|---|---|
| Private rooms | Keep the two-to-five-person experience, five-seat limit, invitation expiry, host controls and leave confirmation. Read the invitation from the URL fragment. Keep the host key separate and in memory. A reload can lose host access. |
| Join and preview | Reuse the name field, device previews, speaker test and preview handoff. A click on **Join room** can start audio. Offer a **Start audio** button if playback is blocked. Ask for microphone or camera permission only when someone uses that device. |
| Camera and microphone | Keep one of each, device switching, mirrored self-view, mute, level meters, outgoing microphone gain and requested noise suppression and echo cancellation. Device names, availability and recovery depend on browser permissions. |
| Listening | Use Web Audio to keep each voice and soundtrack separate. Keep local volume, mute, speaker mute, active-speaker detection and per-source settings during reconnect. A viewer can lower a friend's voice without changing the film or anyone else's mix. |
| Call view | Reuse the four layouts, fullscreen presentation, movable and resizable in-page speaker tile, local device buttons, keyboard controls, feedback and reduced motion. Fullscreen requires a user action. Shortcuts work while Roomtone has focus. |
| Transport and recovery | Reuse the P2P WebSocket coordinator and WebRTC mesh. Each sender still uploads one copy per peer. Direct connectivity and the lack of a relay remain constraints. Background tabs can be suspended, so rejoining may be necessary. |
| Video and timing | Retain resolution and frame-rate targets and adjust each outgoing feed separately where supported. Pair screen video and sound from the same capture. Actual quality depends on the device and network. Fine timing corrections require browser playout statistics and delay controls. |
| Preferences and diagnostics | Store preferences and a rolling seven-day log in browser storage. Provide copy and download actions. Storage can be cleared, and device identifiers can change. Keep credentials and invitation codes out of saved data. |

### Features with browser limits

| Desktop capability | What changes on the web |
|---|---|
| Screen and window previews | The browser owns the picker. Roomtone can suggest a tab, window or display, but cannot list all surfaces, build its own thumbnail grid or silently reselect a saved screen. Each new capture requires a user action and a choice. |
| Film sound | Use desktop Google Chrome and ask the host to choose the film tab and enable its audio. Check for an audio track before claiming sound is shared. If none arrives, offer another selection. A window or monitor can return video alone. A protected player may block capture. |
| Separate stream mute | Roomtone can silence the outgoing soundtrack and preserve the viewer's mix. Keeping the track open allows instant unmute, with capture still active. Stopping capture as on desktop requires fresh consent to restart it. Make this distinction visible to the presenter. |
| System audio excluding the call | Some browser and OS combinations offer system or window sound. A page cannot select OS processes and exclude an entire process tree like the native helpers. Even an own-audio restriction targets the capturing document. Sharing just the film tab keeps the call in a separate tab and avoids mixing it into the film. |
| Remote play and pause | A desktop presenter can grant access to browser viewers. Space toggles playback and arrows seek when supported. A web presenter controls the film in its tab. Viewers see disabled controls with an explanation. |
| Headphones and speakers | Independent volume and mute work with the default output. Routing each source to a different device requires browser support for output selection and permission to use those devices. Fall back to the system output where unavailable. |
| Floating speaker window | A browser with Document Picture-in-Picture can show the speaker, controls and notices. Automatic opening depends on browser rules and user settings. The browser controls window placement. Use the in-page tile when a floating window is unavailable. |
| OS integration | A website cannot run the native capture helper, open arbitrary OS privacy panels, query the same kernel and build details or reveal a downloaded log in Finder or Explorer. Use browser permission guidance, available diagnostics and normal downloads. |

### Browser setup

Choose **Share film** in desktop Chrome and enable tab sound. Safari, Firefox and Edge can join as viewers. The presenter operates playback in the film tab. Browser participants can adjust the film volume and use their microphone and camera independently.

### Browser references

- [Microphone and camera permission](https://developer.mozilla.org/en-US/docs/Web/API/MediaDevices/getUserMedia), [device enumeration](https://developer.mozilla.org/en-US/docs/Web/API/MediaDevices/enumerateDevices) and [audio playback policies](https://developer.mozilla.org/en-US/docs/Web/Media/Guides/Autoplay).
- [Screen capture specification](https://w3c.github.io/mediacapture-screen-share/), [display capture options](https://developer.mozilla.org/en-US/docs/Web/API/MediaDevices/getDisplayMedia), [browser audio compatibility](https://github.com/mdn/browser-compat-data/blob/main/api/MediaDevices.json) and [Chrome sharing controls](https://developer.chrome.com/docs/web-platform/screen-sharing-controls).
- [Same-origin restrictions](https://developer.mozilla.org/en-US/docs/Web/Security/Defenses/Same-origin_policy) and [media session actions](https://developer.mozilla.org/en-US/docs/Web/API/MediaSession/setActionHandler).
- [Web Audio](https://developer.mozilla.org/en-US/docs/Web/API/Web_Audio_API), [speaker selection](https://developer.mozilla.org/en-US/docs/Web/API/MediaDevices/selectAudioOutput) and [per-element output routing](https://developer.mozilla.org/en-US/docs/Web/API/HTMLMediaElement/setSinkId).
- [Document Picture-in-Picture](https://developer.chrome.com/docs/web-platform/document-picture-in-picture) and [automatic Picture-in-Picture](https://developer.chrome.com/blog/automatic-picture-in-picture).
- [WebRTC sender settings](https://developer.mozilla.org/en-US/docs/Web/API/RTCRtpSender/setParameters), [playout timestamps](https://developer.mozilla.org/en-US/docs/Web/API/RTCInboundRtpStreamStats/estimatedPlayoutTimestamp) and [jitter buffer controls](https://developer.mozilla.org/en-US/docs/Web/API/RTCRtpReceiver/jitterBufferTarget).
- [Cross-origin requests](https://developer.mozilla.org/en-US/docs/Web/HTTP/Guides/CORS) and [browser storage retention](https://developer.mozilla.org/en-US/docs/Web/API/Storage_API/Storage_quotas_and_eviction_criteria).
