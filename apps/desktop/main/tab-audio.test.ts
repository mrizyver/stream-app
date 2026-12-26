import {once} from 'node:events'
import {afterEach, expect, it, vi} from 'vitest'
import {WebSocket} from 'ws'
import {startTabAudio} from './tab-audio'

let stop: (() => void) | undefined
afterEach(() => stop?.())

async function bridge() {
  const samples = vi.fn()
  const error = vi.fn()
  const url = await new Promise<URL>(resolve => {
    stop = startTabAudio(samples, error, async url => resolve(new URL(url)))
  })
  const address = 'ws://' + url.host + '/audio'
  const connect = (key = url.hash.slice(1), origin = url.origin) => new WebSocket(address, key, {origin})
  return {connect, samples, error}
}

it('accepts one authenticated tab and stops forwarding audio after cleanup', async () => {
  const {connect, samples, error} = await bridge()
  await expect(once(connect('wrong-key'), 'open')).rejects.toThrow()
  await expect(once(connect(undefined, 'https://example.org'), 'open')).rejects.toThrow()
  const client = connect()
  await once(client, 'open')
  await expect(once(connect(), 'open')).rejects.toThrow()
  const data = new Float32Array(4096).fill(0.25)
  client.send(data)
  await vi.waitFor(() => expect(samples).toHaveBeenCalledWith(data.buffer))
  const closed = once(client, 'close')
  stop!()
  await closed
  expect(error).not.toHaveBeenCalled()
  expect(samples).toHaveBeenCalledTimes(1)
})

it('ends capture on malformed PCM and reports a single failure', async () => {
  const {connect, samples, error} = await bridge()
  const client = connect()
  await once(client, 'open')
  const closed = once(client, 'close')
  client.send(new Uint8Array(7))
  await closed
  expect(samples).not.toHaveBeenCalled()
  expect(error).toHaveBeenCalledExactlyOnceWith('Invalid tab audio packet.')
})

it('distinguishes a browser-ended capture from a lost connection', async () => {
  const {connect, error} = await bridge()
  const client = connect()
  await once(client, 'open')
  const closed = once(client, 'close')
  client.close(4004)
  await closed
  await vi.waitFor(() => expect(error).toHaveBeenCalledExactlyOnceWith('The browser ended tab sharing.'))
})
