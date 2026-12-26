import {randomBytes} from 'node:crypto'
import {createServer} from 'node:http'
import {WebSocketServer, type WebSocket} from 'ws'

// The browser captures just the selected tab. Send Float32LE stereo in
// roughly 43 ms packets, matching the native helpers' 48 kHz format.
const packetBytes = 2048 * 2 * Float32Array.BYTES_PER_ELEMENT
const worklet = `
class TabAudio extends AudioWorkletProcessor {
  samples = new Float32Array(4096)
  offset = 0
  process([channels]) {
    const [left, right = left] = channels
    if (!left) return true
    for (let i = 0; i < left.length; i++) {
      this.samples[this.offset++] = left[i]
      this.samples[this.offset++] = right[i]
      if (this.offset === this.samples.length) {
        this.port.postMessage(this.samples.buffer, [this.samples.buffer])
        this.samples = new Float32Array(4096)
        this.offset = 0
      }
    }
    return true
  }
}
registerProcessor('tab-audio', TabAudio)
`

const page = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Roomtone · Share tab audio</title>
<style>
  body { background: #101318; color: #eef1f5; font: 16px/1.5 system-ui; margin: 14vh auto; max-width: 500px; padding: 24px }
  h1 { font-size: 24px }
  button { background: #ff9a64; border: 0; padding: 12px 18px; border-radius: 8px; font: inherit; font-weight: 600; cursor: pointer }
  button:disabled { opacity: .5 }
</style>
<h1>Share tab audio</h1>
<p>Choose the tab playing your video and enable tab audio. Keep this page open while sharing.</p>
<p>For fullscreen, press <strong>F11</strong> in the video’s Chrome or Edge window first, then use the player’s fullscreen button.</p>
<button disabled>Share tab audio</button>
<p role="status">Connecting to Roomtone…</p>
<script>
  const button = document.querySelector('button')
  const status = document.querySelector('[role=status]')
  const socket = new WebSocket('ws://' + location.host + '/audio', location.hash.slice(1))
  let stream, context
  function stop(message) {
    button.disabled = true
    status.textContent = message
    stream?.getTracks().forEach(track => track.stop())
    context?.close()
  }
  socket.onopen = () => {
    button.disabled = false
    status.textContent = ''
  }
  socket.onclose = event => {
    if (event.code !== 4001 && event.code !== 4002) stop('Tab audio stopped. You can close this page.')
  }
  window.addEventListener('pagehide', () => socket.close(4003))
  button.onclick = async () => {
    button.disabled = true
    try {
      stream = await navigator.mediaDevices.getDisplayMedia({
        // Chrome requires a video track. The separate screen share supplies the picture.
        video: {displaySurface: 'browser', frameRate: {ideal: 1}}, audio: true, systemAudio: 'exclude',
        selfBrowserSurface: 'exclude', surfaceSwitching: 'exclude', monitorTypeSurfaces: 'exclude'
      })
      const [video] = stream.getVideoTracks()
      const [audio] = stream.getAudioTracks()
      if (socket.readyState !== WebSocket.OPEN) return stop('Tab audio stopped.')
      if (video?.getSettings().displaySurface !== 'browser' || !audio) {
        stop('Choose a browser tab with tab audio enabled.')
        return socket.close(4001)
      }
      video.onended = () => socket.close(4004)
      audio.onended = () => socket.close(4005)
      context = new AudioContext({sampleRate: 48000})
      await context.audioWorklet.addModule('/worklet.js')
      if (socket.readyState !== WebSocket.OPEN) return
      const encoder = new AudioWorkletNode(context, 'tab-audio', {
        numberOfOutputs: 0, channelCount: 2, channelCountMode: 'explicit'
      })
      encoder.port.onmessage = ({data}) => {
        if (socket.readyState === WebSocket.OPEN && socket.bufferedAmount < 32768) socket.send(data)
      }
      context.createMediaStreamSource(stream).connect(encoder)
      await context.resume()
      if (socket.readyState !== WebSocket.OPEN) return
      status.textContent = 'Tab audio is sharing'
      button.textContent = 'Stop tab audio'
      button.onclick = () => socket.close(4006)
      button.disabled = false
    } catch {
      stop('Open this page in Chrome or Edge and choose a tab with audio.')
      socket.close(4002)
    }
  }
</script>
</html>`

export function startTabAudio(onSamples: (data: ArrayBuffer) => void, onError: (message: string) => void,
                              open: (url: string) => Promise<void>,
                              log: (event: string) => void = () => {}) {
  const key = randomBytes(24).toString('hex')
  const sockets = new WebSocketServer({noServer: true, maxPayload: packetBytes})
  let client: WebSocket | undefined
  let closed = false
  let origin = ''
  const server = createServer((request, response) => {
    const script = request.url === '/worklet.js'
    if (request.method !== 'GET' || !origin || request.headers.host !== new URL(origin).host ||
        (!script && request.url !== '/')) {
      response.writeHead(404).end()
      return
    }
    response.writeHead(200, {
      'Content-Type': script ? 'text/javascript' : 'text/html; charset=utf-8',
      'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'self'; connect-src " + origin.replace('http:', 'ws:') +
        "; script-src 'self' 'unsafe-inline'; style-src 'unsafe-inline'; frame-ancestors 'none'",
    })
    response.end(script ? worklet : page)
  })

  function stop() {
    if (closed) return
    closed = true
    client?.close()
    sockets.close()
    server.close()
    server.closeAllConnections()
  }
  function fail(message: string) {
    if (closed) return
    stop()
    onError(message)
  }
  server.on('upgrade', (request, socket, head) => {
    if (closed || client || request.url !== '/audio' || request.headers.origin !== origin ||
        request.headers['sec-websocket-protocol'] !== key) {
      socket.destroy()
      return
    }
    sockets.handleUpgrade(request, socket, head, ws => {
      client = ws
      log('browser page connected')
      ws.on('message', (data, binary) => {
        if (closed) return
        if (!binary || !Buffer.isBuffer(data) || data.length !== packetBytes) return fail('Invalid tab audio packet.')
        onSamples(Uint8Array.from(data).buffer)
      })
      ws.on('error', () => fail('The browser audio connection failed.'))
      ws.on('close', code => {
        if (closed) return
        const reasons: Record<number, string> = {
          4001: 'Choose a browser tab and enable tab audio.',
          4002: 'Open the sharing page in Chrome or Edge and allow tab audio.',
          4003: 'The tab audio page closed.',
          4004: 'The browser ended tab sharing.',
          4005: 'The browser ended the audio track.',
          4006: 'Tab audio stopped from the browser.',
        }
        log('browser audio closed with code ' + code)
        fail(reasons[code] ?? 'Browser tab audio disconnected. Unmute stream sound to reconnect.')
      })
    })
  })
  server.on('error', () => fail('Unable to open the browser audio page.'))
  server.listen(0, '127.0.0.1', () => {
    const address = server.address()
    if (closed || !address || typeof address === 'string') return
    origin = 'http://127.0.0.1:' + address.port
    void open(origin + '/#' + key).then(() => log('default browser launch accepted'))
      .catch(() => fail('Open the sharing page in Chrome or Edge.'))
  })
  return stop
}
