import { releases, validateManifest } from './release.mjs'

const status = document.querySelector('[role=status]')
const retry = document.querySelector('.status button')
const notes = document.querySelector('#notes')
const cards = [...document.querySelectorAll('[data-format]')]
const install = document.querySelector('#install')
// Room Tone, 9NM80ZZLF9TB. Enable only after verifying the public product page.
const storeAvailable = false
if (storeAvailable) {
  const link = document.querySelector('#store a')
  link.href = 'https://apps.microsoft.com/detail/9NM80ZZLF9TB'
  link.textContent = 'Get from Microsoft Store'
}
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

function openGuide(format) {
  const guide = document.querySelector('#install-' + format)
  for (const section of install.querySelectorAll('details')) section.open = section === guide
  guide.querySelector('summary').focus({ preventScroll: true })
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches
  const target = guide.getBoundingClientRect().top - install.getBoundingClientRect().top < innerHeight / 2
    ? install : guide
  target.scrollIntoView({ behavior: reduced ? 'instant' : 'smooth', block: 'start' })
}

function showRelease({ tag, files }) {
  const base = `${releases}/download/${tag}/`
  notes.href = `${releases}/tag/${tag}`
  notes.firstChild.textContent = 'Release notes '
  for (const card of cards) {
    const format = card.dataset.format
    const installers = files.filter(item => item.name.endsWith('.' + format))
    const container = card.querySelector('.file')
    container.replaceChildren()
    if (format === 'dmg' && installers.length === 2) card.querySelector('p').textContent = 'macOS 14.2+'
    for (const file of installers) {
      const link = document.createElement('a')
      link.href = base + file.name
      link.target = '_blank'
      link.rel = 'noopener noreferrer'
      link.addEventListener('click', () => openGuide(format))
      const label = file.arch === 'arm64' ? 'Apple silicon' : 'Intel'
      link.textContent = installers.length > 1 ? label : 'Download ' + format.toUpperCase()
      link.setAttribute('aria-label', 'Download ' + format.toUpperCase() + ' for ' +
        card.querySelector('h3').textContent + (format === 'dmg' ? ' · ' + label : ''))
      const size = document.createElement('small')
      size.textContent = (file.size / 1048576).toFixed(1) + ' MiB'
      container.append(link, size)
    }
    if (format === 'deb' || format === 'rpm') {
      const manager = format === 'deb' ? 'apt' : 'dnf'
      document.querySelector('#install-' + format + ' code').textContent = 'sudo ' + manager + ' install ./' + installers[0].name
    }
  }
  status.textContent = 'Build ' + tag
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
