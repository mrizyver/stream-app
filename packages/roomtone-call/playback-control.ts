import type {PlaybackAction, PlaybackResult, SeekDirection} from './contracts'

type Scope = {share: string; grant: string}
type Request = Scope & {sequence: number}
type Response = PlaybackResult | SeekDirection | 'unavailable'
type Result = Response | 'denied' | 'failed'
export type PlaybackMessage =
  | (Scope & {type: 'grant'; replay?: true; seek?: true; seekOnly?: true})
  | (Scope & {type: 'revoke'})
  | (Request & {type: PlaybackAction})
  | (Request & {type: 'result'; result: Result})

type Pending = {
  resolve: (result: Response) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
  retry?: ReturnType<typeof setTimeout>
}
type Grant = Request & {
  pending?: Pending; waiting?: ReturnType<typeof setTimeout>; replay?: boolean; seek?: boolean
  action?: PlaybackAction; result?: Result; seekOnly?: boolean
}

export function playbackSpace(event: KeyboardEvent) {
  return (event.key === ' ' || event.code === 'Space') && !event.isComposing &&
    !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey
}

export function playbackKey(event: KeyboardEvent): PlaybackAction | undefined {
  if (playbackSpace(event)) return 'play-pause'
  if (event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
  if (event.key === 'ArrowLeft') return 'backward'
  if (event.key === 'ArrowRight') return 'forward'
}

function valid(value: unknown): value is PlaybackMessage {
  if (!value || typeof value !== 'object') return false
  const message = value as PlaybackMessage
  if (typeof message.share !== 'string' || !/^[-a-z0-9]{1,48}$/.test(message.share) ||
      typeof message.grant !== 'string' || !/^[a-f0-9-]{36}$/.test(message.grant)) return false
  if (message.type === 'grant' || message.type === 'revoke') return true
  if (!('sequence' in message) || !Number.isSafeInteger(message.sequence) || message.sequence <= 0) return false
  return message.type === 'play-pause' || message.type === 'backward' || message.type === 'forward' ||
    (message.type === 'result' && ['play', 'pause', 'toggle', 'backward', 'forward', 'unavailable', 'denied', 'failed'].includes(message.result))
}

// Each side has at most one active share. The peer key comes from the
// authenticated signaling envelope, never from an identity in the payload.
export class PlaybackControl {
  private readonly granted = new Map<string, Grant>()
  private readonly received = new Map<string, Grant>()
  private readonly revoked = new Set<string>()
  private busy = false
  private seekOnlyShare?: string

  constructor(private active: (peer: string, share: string, local: boolean) => boolean,
              private send: (peer: string, message: PlaybackMessage) => boolean,
              private command: (() => Promise<PlaybackResult>) | undefined,
              private changed: () => void,
              private report: (error: unknown) => void,
              private connected: (peer: string) => boolean,
              private notify?: (peer: string, share: string, action: PlaybackAction) => void,
              private seeking?: {
                supported: (share: string) => boolean
                send: (direction: SeekDirection) => Promise<'sent' | 'unavailable'>
              },
              private log?: (detail: string) => void) {}

  hasGrant(share: string, peer: string) {
    return this.granted.get(peer)?.share === share && this.active(peer, share, true)
  }

  canControl(peer: string, share: string) {
    return this.received.get(peer)?.share === share && this.active(peer, share, false)
  }

  canSeek(peer: string, share: string) {
    return this.canControl(peer, share) && this.received.get(peer)?.seek === true
  }

  setSeekOnly(share?: string) {
    this.seekOnlyShare = share
  }

  canToggle(peer: string, share: string) {
    return this.canControl(peer, share) && !this.received.get(peer)?.seekOnly
  }

  supportsSeeking(share: string) {
    return this.seeking?.supported(share) === true
  }

  // Presenter and viewer requests share a single native command slot.
  async toggleLocal(action: PlaybackAction = 'play-pause', share = ''): Promise<Response> {
    if (!this.command) return 'unavailable'
    if (action !== 'play-pause' && !this.seeking?.supported(share)) return 'unavailable'
    if (this.busy) throw Error('A playback command is already running.')
    this.busy = true
    try {
      if (action === 'play-pause') return await this.command()
      return await this.seeking!.send(action) === 'sent' ? action : 'unavailable'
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
    } else if (allowed && this.command && this.active(peer, share, true) && previous?.share !== share) {
      const grant = crypto.randomUUID()
      const seek = this.seeking?.supported(share)
      const seekOnly = this.seekOnlyShare === share
      if (!this.send(peer, {type: 'grant', share, grant, replay: true, ...(seek && {seek: true}), ...(seekOnly && {seekOnly: true})})) {
        this.report(Error('Playback control unavailable.'))
        return
      }
      this.revoked.delete(peer)
      this.granted.set(peer, {share, grant, sequence: 0, seek, seekOnly})
    }
    this.changed()
  }

  toggle(peer: string, share: string, action: PlaybackAction = 'play-pause') {
    const grant = this.received.get(peer)
    if (!grant || !this.canControl(peer, share)) return Promise.reject(Error('Playback control denied.'))
    if (grant.pending) return Promise.reject(Error('Waiting for the presenter.'))
    if (action === 'play-pause' && grant.seekOnly) return Promise.reject(Error('Play/Pause unavailable.'))
    if (action !== 'play-pause' && !grant.seek) return Promise.resolve('unavailable' as const)
    const started = performance.now()
    return new Promise<Response>((resolve, reject) => {
      const sequence = ++grant.sequence
      grant.action = action
      const timer = setTimeout(() => this.finish(grant, 'failed'), 5000)
      const log = (result: string) => this.log?.(
        'viewer playback ' + result + ' after ' + Math.round(performance.now() - started) + ' ms')
      grant.pending = {timer, resolve: result => {
        log(result === 'toggle' ? 'sent; player state unknown' : result)
        resolve(result)
      }, reject: error => {
        log(error.message)
        reject(error)
      }}
      const request = {type: action, share, grant: grant.grant, sequence}
      // Only replay an identical request to a presenter that caches its result.
      // A new sequence would toggle an already paused player back to playing.
      if (grant.replay) {
        grant.pending.retry = setTimeout(() => {
          if (grant.pending && grant.sequence === sequence && this.canControl(peer, share)) {
            this.log?.('viewer playback acknowledgement delayed; resending same request')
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
    else if (result === 'failed') pending.reject(Error(grant.action === 'play-pause' ? 'Play/Pause failed.' : 'Seeking unavailable.'))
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
      const current: Grant = {share, grant, sequence: 0, replay: value.replay === true,
        seek: value.seek === true, seekOnly: value.seekOnly === true}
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
    if (value.type === 'play-pause' || value.type === 'backward' || value.type === 'forward') {
      const permission = this.granted.get(peer)
      const {sequence} = value
      const reply = (result: Result) => this.send(peer, {type: 'result', share, grant, sequence, result})
      if (!permission || permission.grant !== grant || !this.hasGrant(share, peer)) {
        reply('denied')
        return
      }
      // Consume the sequence before awaiting IPC. A retry or a late packet
      // must never toggle the original player twice.
      if (sequence === permission.sequence && value.type === permission.action && permission.result) reply(permission.result)
      if (sequence <= permission.sequence) return
      permission.sequence = sequence
      permission.action = value.type
      permission.result = undefined
      try {
        const result = value.type === 'play-pause' && permission.seekOnly ? 'failed' :
          value.type !== 'play-pause' && !permission.seek ? 'unavailable' : await this.toggleLocal(value.type, share)
        if (this.granted.get(peer) === permission && permission.sequence === sequence) {
          permission.result = result
          reply(result)
          if (result !== 'unavailable' && result !== 'failed') this.notify?.(peer, share, value.type)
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
      } else if (value.result === 'failed' || (current.action === 'play-pause'
        ? ['play', 'pause', 'toggle'].includes(value.result)
        : value.result === current.action || value.result === 'unavailable')) this.finish(current, value.result)
    }
  }

  // Called when the roster, share or signaling connection changes.
  sync(localShare?: string, peers: Iterable<string> = []) {
    if (!localShare) {
      this.revoked.clear()
      this.seekOnlyShare = undefined
    }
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
