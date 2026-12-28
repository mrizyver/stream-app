import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { onRequest } from '../functions/api/comments.js'

const origin = 'https://example.test'
const article = 'long-distance-date-ideas'

function setup(t) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec(readFileSync(new URL('../migrations/0001_comments.sql', import.meta.url), 'utf8'))
  const env = {
    COMMENTS_DB: {
      prepare(sql) {
        const query = db.prepare(sql)
        return {
          bind(...args) {
            return {
              all: () => ({ results: query.all(...args) }),
              run() {
                const { changes, lastInsertRowid } = query.run(...args)
                return { meta: { changes, last_row_id: lastInsertRowid } }
              },
            }
          },
        }
      },
    },
  }
  return ({ method = 'GET', slug = article, body, cookie = '', id, before, from = origin } = {}) => {
    const url = new URL('/api/comments', origin)
    url.searchParams.set('article', slug)
    if (id) url.searchParams.set('id', id)
    if (before) url.searchParams.set('before', before)
    const request = new Request(url, {
      method,
      headers: { Origin: from, Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    return onRequest({ env, request })
  }
}

test('comments are public within one article and only the author can delete them', async t => {
  const call = setup(t)
  const body = { body: '  We paused for popcorn.  ' }
  const response = await call({ method: 'POST', body })
  assert.equal(response.status, 201)
  const comment = await response.json()
  assert.match(comment.name, /^\w+ \w+ \w+$/)
  assert.equal(comment.body, body.body.trim())
  const header = response.headers.get('Set-Cookie')
  assert.match(header, /Secure; HttpOnly; SameSite=Strict/)
  const cookie = header.split(';')[0]
  const publicList = await (await call()).json()
  assert.deepEqual(publicList.comments, [{ ...comment, mine: false }])
  assert.deepEqual((await (await call({ cookie })).json()).comments, [comment])
  const slug = 'best-watch-party-apps'
  assert.deepEqual((await (await call({ slug })).json()).comments, [])
  const remove = { method: 'DELETE', id: comment.id }
  assert.equal((await call(remove)).status, 403)
  const other = await call({ method: 'POST', slug, body: { name: 'Alex', body: 'Great idea!' } })
  assert.equal((await other.clone().json()).name, 'Alex')
  const otherCookie = other.headers.get('Set-Cookie').split(';')[0]
  assert.equal((await call({ ...remove, cookie: otherCookie })).status, 404)
  assert.equal((await call({ ...remove, cookie, slug })).status, 404)
  assert.equal((await call({ ...remove, cookie, from: 'https://other.test' })).status, 403)
  assert.equal((await call({ ...remove, cookie })).status, 200)
  assert.deepEqual((await (await call()).json()).comments, [])
})

test('rejects invalid articles, cross-origin submissions and invalid input', async t => {
  const call = setup(t)
  assert.equal((await call({ slug: 'missing' })).status, 404)
  const post = { method: 'POST', body: { body: 'Hello' } }
  assert.equal((await call({ ...post, from: 'https://other.test' })).status, 403)
  for (const body of [{}, { body: ' ' }, { body: 'x'.repeat(2001) }, { body: 1 },
    { name: 'x'.repeat(41), body: 'Hi' }, { name: 'A\nB', body: 'Hi' }]) {
    assert.equal((await call({ ...post, body })).status, 400)
  }
  assert.deepEqual((await (await call()).json()).comments, [])
})

test('older comments load without duplicating newer ones', async t => {
  const call = setup(t)
  for (let i = 0; i < 51; i++) {
    await call({ method: 'POST', body: { body: String(i) } })
  }
  const first = await (await call()).json()
  assert.equal(first.comments.length, 50)
  assert.equal(first.comments[0].body, '50')
  const second = await (await call({ before: first.next })).json()
  assert.equal(second.comments.length, 1)
  assert.equal(second.comments[0].body, '0')
  assert.equal(second.next, null)
})
