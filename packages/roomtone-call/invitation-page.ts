import {downloadUrl, invitationPattern, webOrigin} from './invitations.js'

// Both entry points use the same fixed markup. The private code is added only
// to the two join links, in the browser, after validating the fragment.
export const invitationMarkup = `
  <div class="invitation-card">
    <div class="invitation-brand">
      <span class="invitation-wave" aria-hidden="true"><i></i><i></i><i></i><i></i></span>
      Roomtone
    </div>
    <h1>Roomtone invitation</h1>
    <p id="status" role="status">Choose how to join the call.</p>
    <div class="invitation-options" hidden>
      <a id="open">Open desktop app</a>
      <a id="browser">Open in browser</a>
    </div>
    <a class="invitation-download" href="${downloadUrl}" referrerpolicy="no-referrer">Download desktop app</a>
  </div>`

export const invitationStyles = `
  .invitation {
    box-sizing: border-box;
    display: grid;
    place-items: center;
    min-height: 100vh;
    min-height: 100dvh;
    padding: 20px;
    background: radial-gradient(ellipse at 50% 30%, #29232a, #101318 66%);
    color: #eef1f5;
    font: 16px/1.5 system-ui, sans-serif;
  }
  .invitation-card {
    box-sizing: border-box;
    width: min(100%, 460px);
    padding: clamp(24px, 6vw, 42px);
    background: #191e25;
    border: 1px solid #343a44;
    border-radius: 22px;
    box-shadow: 0 20px 70px #0005;
    text-align: center;
  }
  .invitation-brand, .invitation-wave {
    display: flex;
    align-items: center;
    justify-content: center;
  }
  .invitation-brand { gap: 10px; font-size: 19px; font-weight: 700; letter-spacing: -.5px }
  .invitation-wave { gap: 3px }
  .invitation-wave i { width: 4px; height: 7px; background: #ff9a64; border-radius: 3px }
  .invitation-wave i:nth-child(2) { height: 17px }
  .invitation-wave i:nth-child(3) { height: 23px }
  .invitation-wave i:nth-child(4) { height: 11px }
  .invitation h1 { font-size: clamp(24px, 6vw, 32px); margin: 28px 0 6px; letter-spacing: -1px }
  .invitation p { color: #b7c1ce; margin: 0 0 28px }
  .invitation-options:not([hidden]) { display: grid; gap: 12px }
  .invitation a { color: inherit; text-underline-offset: .25em }
  .invitation a:focus-visible { outline: 2px solid #ff9a64; outline-offset: 4px }
  .invitation-options a {
    font-weight: 600;
    padding: 13px 10px;
    border-radius: 12px;
    background: #232933;
    border: 1px solid #3c4654;
    text-decoration: none;
  }
  .invitation-options a:hover { background: #333c49 }
  .invitation #open { background: #ff9a64; color: #16191e; border-color: transparent }
  .invitation #open:hover { background: #ffb182 }
  .invitation-download { display: inline-block; font-size: 14px; margin-top: 24px }
  .invitation-download:hover { color: #ffb182 }
`

export const invitationScript = `
  const code = location.hash.slice(1)
  if (${invitationPattern}.test(code)) {
    document.getElementById('open').href = 'roomtone://join/' + code
    document.getElementById('browser').href = '${webOrigin}/join?client=web#' + code
    document.querySelector('.invitation-options').hidden = false
  } else {
    document.getElementById('status').textContent = 'This invitation is invalid. Ask for a new link.'
  }
`
