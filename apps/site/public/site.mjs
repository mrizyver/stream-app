import { releases, validateManifest } from './release.mjs'

const status = document.querySelector('[role=status]')
const retry = document.querySelector('.status button')
const notes = document.querySelector('#notes')
const cards = [...document.querySelectorAll('[data-format]')]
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
  }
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
