const section = document.querySelector('#comments')
const slug = location.pathname.split('/')[2]
const endpoint = '/api/comments?article=' + encodeURIComponent(slug)

async function request(url, options) {
  const response = await fetch(url, options)
  const result = await response.json()
  if (!response.ok) throw new Error(result.error)
  return result
}

function renderComment(comment) {
  const item = document.createElement('li')
  const name = document.createElement('strong')
  name.textContent = comment.name
  const date = document.createElement('time')
  date.dateTime = comment.created_at
  date.textContent = new Date(comment.created_at).toLocaleDateString('en', { dateStyle: 'medium' })
  const body = document.createElement('p')
  body.textContent = comment.body
  item.append(name, date, body)
  if (comment.mine) {
    const remove = document.createElement('button')
    remove.type = 'button'
    remove.textContent = 'Delete'
    remove.addEventListener('click', async () => {
      remove.disabled = true
      try {
        await request(endpoint + '&id=' + comment.id, { method: 'DELETE' })
        item.remove()
        status.textContent = 'Comment deleted.'
      } catch {
        status.textContent = 'Could not delete your comment. Try again.'
        remove.disabled = false
      }
    })
    item.append(remove)
  }
  return item
}

section.innerHTML = `
  <h2>Comments</h2>
  <form>
    <label>Name<input name="name" maxlength="40" placeholder="optional"></label>
    <label>Comment<textarea name="body" required maxlength="2000" rows="4"></textarea></label>
    <button type="submit">Post comment</button>
  </form>
  <p role="status"></p>
  <ol></ol>
  <button type="button" hidden>Older comments</button>`
const form = section.querySelector('form')
const status = section.querySelector('[role=status]')
const list = section.querySelector('ol')
const more = section.querySelector('button[type=button]')
let before = null

async function loadComments() {
  more.disabled = true
  try {
    const data = await request(endpoint + (before ? '&before=' + before : ''))
    list.append(...data.comments.map(renderComment))
    before = data.next
    more.hidden = !before
    more.textContent = 'Older comments'
    status.textContent = ''
  } catch {
    status.textContent = 'Could not load comments.'
    more.hidden = false
    more.textContent = 'Try again'
  } finally {
    more.disabled = false
  }
}

more.addEventListener('click', loadComments)
form.addEventListener('submit', async event => {
  event.preventDefault()
  const button = form.querySelector('button')
  const input = new FormData(form)
  if (!input.get('body').trim()) {
    status.textContent = 'Write a comment first.'
    return
  }
  button.disabled = true
  try {
    const comment = await request(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(Object.fromEntries(input)),
    })
    list.prepend(renderComment(comment))
    form.reset()
    status.textContent = 'Comment posted.'
  } catch {
    status.textContent = 'Could not post your comment. Try again.'
  } finally {
    button.disabled = false
  }
})
loadComments()
