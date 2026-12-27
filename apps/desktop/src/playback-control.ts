import type {PlaybackResult} from './contracts'

type Scope = {share: string; grant: string}
type Request = Scope & {sequence: number}
type Result = PlaybackResult | 'denied' | 'failed'
export type PlaybackMessage =
  | (Scope & {type: 'grant'; replay?: true})
  | (Scope & {type: 'revoke'})
  | (Request & {type: 'play-pause'})
  | (Request & {type: 'result'; result: Result})

type Pending = {
  resolve: (result: PlaybackResult) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
  retry?: ReturnType<typeof setTimeout>
}
type Grant = Request & {pending?: Pending; waiting?: ReturnType<typeof setTimeout>; replay?: boolean; result?: Result}

export function playbackSpace(event: KeyboardEvent) {
  return (event.key === ' ' || event.code === 'Space') && !event.isComposing &&
    !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey
}

function valid(value: unknown): value is PlaybackMessage {
  if (!value || typeof value !== 'object') return false
  const message = value as PlaybackMessage
  if (typeof message.share !== 'string' || !/^[-a-z0-9]{1,48}$/.test(message.share) ||
      typeof message.grant !== 'string' || !/^[a-f0-9-]{36}$/.test(message.grant)) return false
  if (message.type === 'grant' || message.type === 'revoke') return true
  if (!('sequence' in message) || !Number.isSafeInteger(message.sequence) || message.sequence <= 0) return false
  return message.type === 'play-pause' || (message.type === 'result' &&
    ['play', 'pause', 'toggle', 'denied', 'failed'].includes(message.result))
}

// Each side has at most one active share. The peer key comes from the
// authenticated signaling envelope, never from an identity in the payload.
export class PlaybackControl {
  private readonly granted = new Map<string, Grant>()
  private readonly received = new Map<string, Grant>()
  private readonly revoked = new Set<string>()
  private busy = false

  constructor(private active: (peer: string, share: string, local: boolean) => boolean,
              private send: (peer: string, message: PlaybackMessage) => boolean,
              private command: () => Promise<PlaybackResult>,
              private changed: () => void,
              private report: (error: unknown) => void,
              private connected: (peer: string) => boolean,
              private notify?: (peer: string, share: string) => void) {}

  hasGrant(share: string, peer: string) {
    return this.granted.get(peer)?.share === share && this.active(peer, share, true)
  }

  canControl(peer: string, share: string) {
    return this.received.get(peer)?.share === share && this.active(peer, share, false)
  }

  // Presenter and viewer requests share a single native command slot.
  async toggleLocal() {
    if (this.busy) throw Error('A playback command is already running.')
    this.busy = true
    try {
      return await this.command()
    } catch (error) {
      this.report(error)
      throw error
    } finally {
      this.busy = false
    }
  }

  setGrant(share: string, peer: string, allowed: boolean) {
    const previous = this.granted.get(peer)
    if (previous?.share === share && !allowed) {
      this.revoked.add(peer)
      this.granted.delete(peer)
      this.send(peer, {type: 'revoke', share, grant: previous.grant})
    } else if (allowed && this.active(peer, share, true) && previous?.share !== share) {
      const grant = crypto.randomUUID()
      if (!this.send(peer, {type: 'grant', share, grant, replay: true})) {
        this.report(Error('Playback control unavailable.'))
        return
      }
      this.revoked.delete(peer)
      this.granted.set(peer, {share, grant, sequence: 0})
    }
    this.changed()
  }

  toggle(peer: string, share: string) {
    const grant = this.received.get(peer)
    if (!grant || !this.canControl(peer, share)) return Promise.reject(Error('Playback control denied.'))
    if (grant.pending) return Promise.reject(Error('Waiting for the presenter.'))
    const started = performance.now()
    return new Promise<PlaybackResult>((resolve, reject) => {
      const sequence = ++grant.sequence
      const timer = setTimeout(() => this.finish(grant, 'failed'), 5000)
      const log = (result: string) => globalThis.window?.desktop?.logEvent?.('source',
        'viewer playback ' + result + ' after ' + Math.round(performance.now() - started) + ' ms')
      grant.pending = {timer, resolve: result => {
        log(result === 'toggle' ? 'sent; player state unknown' : result)
        resolve(result)
      }, reject: error => {
        log(error.message)
        reject(error)
      }}
      const request = {type: 'play-pause', share, grant: grant.grant, sequence} as const
      // Only replay an identical request to a presenter that caches its result.
      // A new sequence would toggle an already paused player back to playing.
      if (grant.replay) {
        grant.pending.retry = setTimeout(() => {
          if (grant.pending && grant.sequence === sequence && this.canControl(peer, share)) {
            globalThis.window?.desktop?.logEvent?.('source', 'viewer playback acknowledgement delayed; resending same request')
            this.send(peer, request)
          }
        }, 1000)
      }
      if (!this.send(peer, request)) {
        this.finish(grant, 'failed')
      }
    })
  }

  private finish(grant: Grant, result: Result) {
    const pending = grant.pending
    if (!pending) return
    clearTimeout(pending.timer)
    clearTimeout(pending.retry)
    grant.pending = undefined
    if (result === 'denied') pending.reject(Error('Playback control denied.'))
    else if (result === 'failed') pending.reject(Error('Play/Pause failed.'))
    else pending.resolve(result)
  }

  private forget(peer: string) {
    const grant = this.received.get(peer)
    if (!grant) return
    clearTimeout(grant.waiting)
    this.received.delete(peer)
    this.finish(grant, 'denied')
  }

  async receive(peer: string, value: unknown) {
    if (!valid(value)) return
    const {share, grant} = value
    if (value.type === 'grant') {
      if (!this.connected(peer)) return
      const previous = this.received.get(peer)
      if (previous?.grant === grant) return
      this.forget(peer)
      const current: Grant = {share, grant, sequence: 0, replay: value.replay === true}
      // Signaling can arrive before WebRTC finishes attaching the video.
      // A pending grant cannot authorize a command without the exact live share.
      if (!this.active(peer, share, false)) {
        current.waiting = setTimeout(() => {
          this.forget(peer)
          this.changed()
        }, 10000)
      }
      this.received.set(peer, current)
      this.changed()
      return
    }
    if (value.type === 'play-pause') {
      const permission = this.granted.get(peer)
      const {sequence} = value
      const reply = (result: Result) => this.send(peer, {type: 'result', share, grant, sequence, result})
      if (!permission || permission.grant !== grant || !this.hasGrant(share, peer)) {
        reply('denied')
        return
      }
      // Consume the sequence before awaiting IPC. A retry or a late packet
      // must never toggle the original player twice.
      if (sequence === permission.sequence && permission.result) reply(permission.result)
      if (sequence <= permission.sequence) return
      permission.sequence = sequence
      permission.result = undefined
      try {
        const result = await this.toggleLocal()
        if (this.granted.get(peer) === permission && permission.sequence === sequence) {
          permission.result = result
          reply(result)
          this.notify?.(peer, share)
        }
      } catch {
        if (this.granted.get(peer) === permission && permission.sequence === sequence) {
          permission.result = 'failed'
          reply('failed')
        }
      }
      return
    }
    const current = this.received.get(peer)
    if (!current || current.grant !== grant || current.share !== share) return
    if (value.type === 'revoke') {
      this.forget(peer)
      this.changed()
    } else if (value.type === 'result' && value.sequence === current.sequence) {
      if (value.result === 'denied') {
        this.forget(peer)
        this.changed()
      } else this.finish(current, value.result)
    }
  }

  // Called when the roster, share or signaling connection changes.
  sync(localShare?: string, peers: Iterable<string> = []) {
    if (!localShare) this.revoked.clear()
    for (const [peer, permission] of this.granted) {
      if (!this.active(peer, permission.share, true)) {
        this.granted.delete(peer)
        this.send(peer, {type: 'revoke', share: permission.share, grant: permission.grant})
      }
    }
    if (localShare) {
      for (const peer of peers) {
        if (!this.revoked.has(peer) && !this.hasGrant(localShare, peer)) this.setGrant(localShare, peer, true)
      }
    }
    for (const [peer, permission] of this.received) {
      if (this.active(peer, permission.share, false)) {
        clearTimeout(permission.waiting)
        permission.waiting = undefined
      } else if (!permission.waiting || !this.connected(peer)) this.forget(peer)
    }
  }
}
