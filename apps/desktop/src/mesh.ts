import {Mesh as CallMesh} from '../../../packages/roomtone-call/mesh'

export class Mesh extends CallMesh {
  protected log(detail: string) {
    globalThis.window?.desktop?.logEvent?.('connection', detail)
  }
}
