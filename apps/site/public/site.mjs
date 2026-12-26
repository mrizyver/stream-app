import { releases, validateManifest } from './release.mjs'

const status = document.querySelector('[role=status]')
const retry = document.querySelector('button')
const notes = document.querySelector('#notes')
const cards = [...document.querySelectorAll('article')]
const checksums = document.querySelector('#checksums')
const hashes = document.querySelector('#hashes')
const platform = navigator.userAgentData?.platform || navigator.platform
const suggestion = /Win/i.test(platform) ? 'exe' :
  /Ubuntu/i.test(navigator.userAgent) ? 'deb' :
  /Fedora/i.test(navigator.userAgent) ? 'rpm' : null

for (const card of cards) {
  if (card.dataset.format === suggestion) {
    const hint = document.createElement('span')
    hint.textContent = 'Suggested'
    card.append(hint)
  }
}

function showRelease({ tag, files }) {
  const base = `${releases}/download/${tag}/`
  notes.href = `${releases}/tag/${tag}`
  notes.firstChild.textContent = 'Release notes '
  document.querySelector('#sums').href = base + 'SHA256SUMS'
  for (const card of cards) {
    const format = card.dataset.format
    const file = files.find(item => item.name.endsWith('.' + format))
    const link = document.createElement('a')
    link.href = base + file.name
    link.textContent = 'Download ' + format.toUpperCase()
    link.setAttribute('aria-label', link.textContent + ' for ' + card.querySelector('h3').textContent)
    const size = document.createElement('small')
    size.textContent = (file.size / 1048576).toFixed(1) + ' MiB'
    card.querySelector('.file').replaceChildren(link, size)
    const name = document.createElement('strong')
    name.textContent = file.name
    const hash = document.createElement('code')
    hash.textContent = file.sha256
    hashes.append(name, hash)
  }
  checksums.hidden = false
  status.textContent = 'Latest version ' + tag
}

async function loadRelease() {
  retry.hidden = true
  status.textContent = 'Checking for a release…'
  try {
    const response = await fetch('/api/release', { cache: 'no-store', signal: AbortSignal.timeout(9000) })
    if (response.status === 404) {
      status.textContent = 'No installers are available yet. Check the releases page or try again later.'
    } else {
      if (!response.ok) throw new Error('Unavailable')
      showRelease(validateManifest(await response.json()))
      return
    }
  } catch {
    status.textContent = 'The latest release could not be verified. Try again or check the releases page.'
  }
  retry.hidden = false
}

retry.addEventListener('click', loadRelease)
loadRelease()

// Draw a static waveform at the display resolution.
const canvas = document.querySelector('canvas')
const context = canvas.getContext('2d')
function drawWave() {
  const scale = Math.min(devicePixelRatio, 2)
  const width = canvas.clientWidth
  const height = canvas.clientHeight
  canvas.width = width * scale
  canvas.height = height * scale
  context.scale(scale, scale)
  for (let x = 0; x < width; x += 4) {
    const t = x / width
    const envelope = Math.sin(Math.PI * t) ** 1.5
    const amplitude = envelope * (0.18 + 0.62 * Math.sin(12 * t - 1) ** 2 + 0.2 * Math.sin(41 * t) ** 2)
    const length = height * amplitude * (0.7 + 0.3 * Math.cos(x * 13))
    const y = height * (0.5 + 0.09 * Math.sin(t * 15) * envelope)
    context.fillStyle = `rgba(255,154,100,${0.25 + 0.75 * envelope})`
    context.fillRect(x, y - length / 2, 2, length + 2)
  }
}
new ResizeObserver(drawWave).observe(canvas)
