import {useCallback, useEffect, useRef, useState} from 'react'
import type {UpdateOffer} from './versions'

// An older or temporarily unavailable coordinator can still admit callers.
// The create and join requests enforce the current policy independently.
export function useLobbyUpdate(inCall: boolean, check: () => Promise<UpdateOffer | undefined>) {
  const [offer, show] = useState<UpdateOffer>()
  const pending = useRef(0)
  const setOffer = useCallback((next: UpdateOffer | undefined) => {
    ++pending.current
    show(next)
  }, [])
  useEffect(() => {
    if (inCall) return
    const request = ++pending.current
    void check().then(next => {
      if (pending.current === request) show(next)
    }).catch(() => {})
    return () => {++pending.current}
  }, [inCall, check])
  return {offer, setOffer}
}

export function UpdateNotice({offer, children}: {offer: UpdateOffer; children: React.ReactNode}) {
  return <section className="update-notice" aria-label="Roomtone update">
    <strong role={offer.required ? 'alert' : 'status'}>
      {offer.required ? 'Update required' : 'Update available'} · v{offer.version}
    </strong>
    {children}
  </section>
}
