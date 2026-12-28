const articles = new Set([
  'long-distance-date-ideas',
  'watch-movies-together-online',
  'best-watch-party-apps',
])
const words = [
  ['Blue', 'Red', 'Golden', 'Green', 'Purple', 'Silver', 'Pink', 'Orange'],
  ['Happy', 'Sleepy', 'Brave', 'Curious', 'Quiet', 'Bouncy', 'Gentle', 'Cozy'],
  ['Otter', 'Panda', 'Fox', 'Penguin', 'Elephant', 'Dog', 'Rabbit', 'Cat'],
]

function randomName() {
  const choices = crypto.getRandomValues(new Uint8Array(words.length))
  return words.map((list, index) => list[choices[index] % list.length]).join(' ')
}

function json(data, status = 200) {
  return Response.json(data, { status, headers: { 'Cache-Control': 'private, no-store' } })
}

async function authorHash(token) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token))
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('')
}

async function submit(request, db, article, author) {
  if (request.headers.get('Content-Type')?.split(';')[0] !== 'application/json') {
    return json({ error: 'Use JSON.' }, 415)
  }
  const input = await request.json().catch(() => null)
  const name = input?.name ?? ''
  const body = input?.body
  if (typeof name !== 'string' || name.length > 40 || /[\r\n]/.test(name) ||
      typeof body !== 'string' || !body.trim() || body.length > 2000) {
    return json({ error: 'Use up to 40 characters for your name and 2,000 for your comment.' }, 400)
  }
  const token = author || crypto.randomUUID()
  const comment = { name: name.trim() || randomName(), body: body.trim(), created_at: new Date().toISOString() }
  const result = await db.prepare(
    'INSERT INTO comments (article, author_hash, name, body, created_at) VALUES (?, ?, ?, ?, ?)'
  ).bind(article, await authorHash(token), comment.name, comment.body, comment.created_at).run()
  const response = json({ ...comment, id: result.meta.last_row_id, mine: true }, 201)
  if (!author) {
    response.headers.set('Set-Cookie',
      `__Host-roomtone-commenter=${token}; Path=/; Max-Age=31536000; Secure; HttpOnly; SameSite=Strict`)
  }
  return response
}

export async function onRequest({ request, env }) {
  const url = new URL(request.url)
  const article = url.searchParams.get('article')
  if (!articles.has(article)) return json({ error: 'Unknown article.' }, 404)
  const db = env.COMMENTS_DB
  if (!db) return json({ error: 'Comments are unavailable.' }, 503)
  const author = request.headers.get('Cookie')?.match(
    /(?:^|;\s*)__Host-roomtone-commenter=([0-9a-f-]{36})(?:;|$)/
  )?.[1]
  try {
    if (request.method === 'GET') {
      const before = Number(url.searchParams.get('before') ?? Number.MAX_SAFE_INTEGER)
      if (!Number.isSafeInteger(before) || before < 1) return json({ error: 'Invalid page.' }, 400)
      const { results } = await db.prepare(
        'SELECT id, name, body, created_at, author_hash = ? AS mine FROM comments WHERE article = ? AND id < ? ORDER BY id DESC LIMIT 51'
      ).bind(author ? await authorHash(author) : '', article, before).all()
      const comments = results.slice(0, 50).map(row => ({ ...row, mine: Boolean(row.mine) }))
      return json({ comments, next: results.length > 50 ? comments.at(-1).id : null })
    }
    if (request.headers.get('Origin') !== url.origin) return json({ error: 'Invalid origin.' }, 403)
    if (request.method === 'POST') return await submit(request, db, article, author)
    if (request.method === 'DELETE') {
      const id = Number(url.searchParams.get('id'))
      if (!Number.isSafeInteger(id) || id < 1) return json({ error: 'Invalid comment.' }, 400)
      if (!author) return json({ error: 'Only the author can delete this comment.' }, 403)
      const result = await db.prepare(
        'DELETE FROM comments WHERE article = ? AND id = ? AND author_hash = ?'
      ).bind(article, id, await authorHash(author)).run()
      if (!result.meta.changes) return json({ error: 'Comment unavailable.' }, 404)
      return json({ deleted: true })
    }
    return json({ error: 'Unsupported method.' }, 405)
  } catch {
    return json({ error: 'Comments are temporarily unavailable.' }, 503)
  }
}
