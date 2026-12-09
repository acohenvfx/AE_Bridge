// The installer name follows package.json's version so a release bump can't
// leave the beta download pointing at the previous DMG. The matching
// beta/AEBridge-<version>.dmg (+ .sha256) must be in BETA_DOWNLOADS before
// this Worker deploys, or the download 404s.
import { VERSION } from './version.mjs'

const INSTALLER_NAME = `AEBridge-${VERSION}.dmg`
const INSTALLER_KEY = `beta/${INSTALLER_NAME}`
const CHECKSUM_NAME = `${INSTALLER_NAME}.sha256`
const CHECKSUM_KEY = `beta/${CHECKSUM_NAME}`

const SUPPORT_EMAIL = 'support@pragmaticfox.com'
const FEEDBACK_KINDS = new Set(['bug', 'feature'])
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const MAX_FEEDBACK_BYTES = 16 * 1024

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  })
}

function cleanText(value, max) {
  return typeof value === 'string' ? value.trim().slice(0, max) : ''
}

async function readFeedbackJson(request) {
  const declaredSize = Number(request.headers.get('content-length') || 0)
  if (declaredSize > MAX_FEEDBACK_BYTES) return { error: 'Request body is too large.' }
  if (!request.body) return { error: 'Request body must be JSON.' }

  const reader = request.body.getReader()
  const chunks = []
  let size = 0
  let reading = true
  while (reading) {
    const { done, value } = await reader.read()
    if (done) {
      reading = false
      continue
    }
    size += value.byteLength
    if (size > MAX_FEEDBACK_BYTES) {
      await reader.cancel()
      return { error: 'Request body is too large.' }
    }
    chunks.push(value)
  }
  const bytes = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  try {
    return { value: JSON.parse(new TextDecoder().decode(bytes)) }
  } catch {
    return { error: 'Request body must be JSON.' }
  }
}

function validateFeedback(value) {
  const feedback = {
    kind: cleanText(value?.kind, 20),
    title: cleanText(value?.title, 120),
    details: cleanText(value?.details, 5000),
    name: cleanText(value?.name, 100),
    email: cleanText(value?.email, 254),
    context: {},
  }
  for (const [key, raw] of Object.entries(value?.context || {}).slice(0, 12)) {
    feedback.context[cleanText(key, 40)] = cleanText(raw, 200)
  }
  if (!FEEDBACK_KINDS.has(feedback.kind)) return 'Choose bug or feature request.'
  if (feedback.title.length < 3) return 'Add a short title (at least 3 characters).'
  if (feedback.details.length < 10) return 'Add a little more detail (at least 10 characters).'
  if (!feedback.name) return 'Add your name.'
  if (!EMAIL_RE.test(feedback.email)) return 'Add a valid email address.'
  return feedback
}

function feedbackText(feedback) {
  const label = feedback.kind === 'bug' ? 'Bug report' : 'Feature request'
  const context = Object.entries(feedback.context)
    .map(([key, value]) => `${key}: ${value}`)
    .join('\n')
  return [
    `${label}: ${feedback.title}`,
    '',
    feedback.details,
    '',
    `Submitted by: ${feedback.name} <${feedback.email}>`,
    context ? `\nAE Bridge context:\n${context}` : '',
  ].filter(Boolean).join('\n')
}

async function sendFeedbackEmail(feedback, env) {
  const label = feedback.kind === 'bug' ? 'Bug' : 'Feature'
  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    signal: AbortSignal.timeout(5000),
    headers: {
      Authorization: `Bearer ${env.RESEND_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      from: env.FEEDBACK_FROM_EMAIL,
      to: [env.SUPPORT_EMAIL || SUPPORT_EMAIL],
      reply_to: feedback.email,
      subject: `[AE Bridge ${label}] ${feedback.title}`,
      text: feedbackText(feedback),
    }),
  })
  if (!response.ok) throw new Error(`Email provider returned ${response.status}`)
}

async function queueBoardsReport(feedback, env) {
  const response = await fetch(env.BOARDS_INBOX_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
    body: JSON.stringify({
      action: 'report',
      app: 'AE Bridge',
      source: 'app',
      type: feedback.kind,
      title: feedback.title,
      details: feedbackText(feedback),
      email: feedback.email,
      version: feedback.context['Helper version'],
    }),
    signal: AbortSignal.timeout(6500),
  })
  if (!response.ok) throw new Error(`Boards inbox returned ${response.status}`)
  const result = await response.json()
  if (result?.ok !== true || typeof result.id !== 'string' || !result.id || result.id === 'ignored') {
    throw new Error('Boards inbox did not accept the report')
  }
  return result.id
}

async function submitFeedback(request, env) {
  if (request.method !== 'POST') {
    return new Response('Method Not Allowed', { status: 405, headers: { Allow: 'POST' } })
  }
  if (!env.BOARDS_INBOX_URL) {
    return jsonResponse({ detail: 'Feedback delivery is currently unavailable.' }, 503)
  }
  const parsed = await readFeedbackJson(request)
  if (parsed.error) return jsonResponse({ detail: parsed.error }, 400)
  const feedback = validateFeedback(parsed.value)
  if (typeof feedback === 'string') return jsonResponse({ detail: feedback }, 422)

  const rateLimit = await env.FEEDBACK_RATE_LIMITER.limit({
    key: request.headers.get('CF-Connecting-IP') || 'unknown-client',
  })
  if (!rateLimit.success) {
    return jsonResponse({ detail: 'Too many requests. Please wait a minute and try again.' }, 429)
  }

  let reportId
  try {
    reportId = await queueBoardsReport(feedback, env)
  } catch {
    console.error({ event: 'boards_feedback_delivery_failed' })
    return jsonResponse({
      detail: 'Could not confirm delivery to Boards. Please email support@pragmaticfox.com.',
    }, 502)
  }
  let emailSent = false
  if (env.RESEND_API_KEY && env.FEEDBACK_FROM_EMAIL) {
    try {
      await sendFeedbackEmail(feedback, env)
      emailSent = true
    } catch {
      console.error({ event: 'feedback_email_delivery_failed', reportId })
    }
  }
  return jsonResponse({ ok: true, reportId, emailSent })
}

async function betaDownload(request, env, key, name, contentType) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response('Method Not Allowed', {
      status: 405,
      headers: { Allow: 'GET, HEAD' },
    })
  }

  const rangeHeader = request.headers.get('Range')
  const object = await env.BETA_DOWNLOADS.get(
    key,
    rangeHeader ? { range: request.headers } : undefined,
  )
  if (!object) return new Response('Beta installer not found', { status: 404 })

  const headers = new Headers()
  object.writeHttpMetadata(headers)
  headers.set('Content-Type', contentType)
  headers.set('Content-Disposition', `attachment; filename="${name}"`)
  headers.set('Cache-Control', 'public, max-age=86400, immutable')
  headers.set('Accept-Ranges', 'bytes')
  headers.set('ETag', object.httpEtag)
  headers.set('X-Content-Type-Options', 'nosniff')

  let status = 200
  if (rangeHeader && object.range) {
    const start = object.range.offset
    const end = start + object.range.length - 1
    headers.set('Content-Range', `bytes ${start}-${end}/${object.size}`)
    headers.set('Content-Length', String(object.range.length))
    status = 206
  } else {
    headers.set('Content-Length', String(object.size))
  }

  return new Response(request.method === 'HEAD' ? null : object.body, { status, headers })
}

function betaInstaller(request, env) {
  return betaDownload(request, env, INSTALLER_KEY, INSTALLER_NAME, 'application/x-apple-diskimage')
}

function betaChecksum(request, env) {
  return betaDownload(request, env, CHECKSUM_KEY, CHECKSUM_NAME, 'text/plain; charset=utf-8')
}

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url)
    if (pathname === '/api/feedback') return submitFeedback(request, env)
    if (pathname === '/download/beta-installer') return betaInstaller(request, env)
    if (pathname === '/download/beta-installer.sha256') return betaChecksum(request, env)
    return env.ASSETS.fetch(request)
  },
}

export {
  CHECKSUM_KEY,
  CHECKSUM_NAME,
  INSTALLER_KEY,
  INSTALLER_NAME,
  betaChecksum,
  betaInstaller,
  submitFeedback,
  validateFeedback,
}
