import {Peer as CallPeer} from '../../../packages/roomtone-call/peer'
export type {Participant, Publication, RemoteSource} from '../../../packages/roomtone-call/peer'

export class Peer extends CallPeer {
  protected report(detail: string) {
    globalThis.window?.desktop?.logEvent?.('connection', detail)
  }
}
