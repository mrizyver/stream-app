import {useLayoutEffect} from 'react'
import {invitationMarkup, invitationStyles} from '../../../packages/roomtone-call/invitation-page'
import {isInvitationCode} from '../../../packages/roomtone-call/invitations'

export function needsInvitationChoice() {
  return location.pathname === '/join' && location.search !== '?client=web'
}

export function InvitationPage() {
  useLayoutEffect(() => {
    function update() {
      const code = location.hash.slice(1)
      const valid = isInvitationCode(code)
      const options = document.querySelector<HTMLElement>('.invitation-options')!
      options.hidden = !valid
      document.getElementById('status')!.textContent = valid
        ? 'Choose how to join the call.'
        : 'This invitation is invalid. Ask for a new link.'
      const desktop = document.getElementById('open')!
      const browser = document.getElementById('browser')!
      if (valid) {
        desktop.setAttribute('href', 'roomtone://join/' + code)
        browser.setAttribute('href', '/join?client=web#' + code)
      } else {
        desktop.removeAttribute('href')
        browser.removeAttribute('href')
      }
    }
    update()
    window.addEventListener('hashchange', update)
    return () => window.removeEventListener('hashchange', update)
  }, [])

  return <>
    <style>{invitationStyles}</style>
    <div className="invitation" dangerouslySetInnerHTML={{__html: invitationMarkup}}/>
  </>
}
