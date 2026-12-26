import {describe, expect, it} from 'vitest'
import {decodeSource, defaultMix, effectiveMix, encodeSource, parseInvite} from './contracts'

describe('invitation validation', () => {
  const code = 'a'.repeat(32)
  it('accepts a code, a desktop link or a link from the configured HTTPS origin', () => {
    expect(parseInvite(code)).toBe(code)
    expect(parseInvite('roomtone://join/' + code)).toBe(code)
    expect(parseInvite('https://call.example/join#' + code, 'https://call.example')).toBe(code)
  })

  it('rejects other origins and malformed paths', () => {
    for (const prefix of ['https://other.example/join#', 'https://call.example.evil/join#',
      'roomtone://open/', 'roomtone://join/extra/', 'http://call.example/join#']) {
      expect(() => parseInvite(prefix + code, 'https://call.example')).toThrow()
    }
  })

  it('accepts pasted whitespace but rejects appended parameters, encoded paths and missing origin binding', () => {
    expect(parseInvite('  roomtone://join/' + code + '\n')).toBe(code)
    for (const invalid of [code.slice(1), code + 'a', code + '?x', code + '#x',
      'roomtone://join/' + code + '/', 'roomtone://join/%61' + code.slice(1),
      'https://call.example/join#' + code]) {
      expect(() => parseInvite(invalid)).toThrow()
    }
  })
})

describe('source controls', () => {
  it('keeps same-label microphones distinct and retains share pairing', () => {
    const mic = {kind: 'mic', id: 'one', label: 'USB'} as const
    expect(encodeSource(mic)).not.toEqual(encodeSource({...mic, id: 'two'}))
    const audio = {kind: 'app', id: 'three', label: 'Movie | audio', pair: 'screen'} as const
    expect(decodeSource(encodeSource(audio))).toEqual(audio)
    expect(decodeSource('mic|one|screen|USB')).toBeUndefined()
    expect(decodeSource('app|three|../screen|Movie')).toBeUndefined()
  })

  it('uses the override before the call output and keeps gain while muted', () => {
    const mix = {volume: 0.3, muted: true, output: 'headphones'}
    expect(effectiveMix(mix, 'speakers')).toEqual({volume: 0, device: 'headphones'})
    expect(effectiveMix({...mix, muted: false}, 'speakers')).toEqual({volume: 0.3, device: 'headphones'})
    expect(effectiveMix(defaultMix, 'speakers').device).toBe('speakers')
    expect(effectiveMix(defaultMix, '').device).toBe('default')
  })

  it('bounds metadata and gain and rejects invalid track identities', () => {
    const name = 'x'.repeat(48)
    const label = 'long label '.repeat(5)
    expect(decodeSource(encodeSource({kind: 'camera', id: name, label}))).toEqual({
      kind: 'camera', id: name, label: label.slice(0, 40),
    })
    for (const raw of ['camera||', 'unknown|one|', 'mic|one/two|', 'share|' + name + 'x|', 'camera|one|pair']) {
      expect(decodeSource(raw)).toBeUndefined()
    }
    expect(effectiveMix({...defaultMix, volume: -1}, '').volume).toBe(0)
    expect(effectiveMix({...defaultMix, volume: 2}, '').volume).toBe(1)
  })
})
