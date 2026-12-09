import assert from 'node:assert/strict'

import { submitFeedback, validateFeedback } from '../worker/index.mjs'

const payload = {
  kind: 'bug',
  title: 'Export button stalls',
  details: 'The export button remains disabled after analyzing a shot.',
  name: 'Test Editor',
  email: 'editor@example.com',
  context: { 'UI build': 'test' },
}

assert.equal(validateFeedback(payload).kind, 'bug')
assert.equal(typeof validateFeedback({ ...payload, kind: 'idea' }), 'string')

const calls = []
const inboxUrl = 'https://script.google.com/macros/s/test/exec'
const originalFetch = globalThis.fetch
globalThis.fetch = async (url, options) => {
  calls.push({ url: String(url), options })
  return Response.json(url === inboxUrl ? { ok: true, id: 'r_test' } : {})
}

try {
  const env = {
    RESEND_API_KEY: 'resend-test',
    FEEDBACK_FROM_EMAIL: 'AE Bridge <feedback@example.com>',
    BOARDS_INBOX_URL: inboxUrl,
    FEEDBACK_RATE_LIMITER: {
      async limit() { return { success: true } },
    },
  }
  const response = await submitFeedback(new Request('https://example.com/api/feedback', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  }), env)
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { ok: true, reportId: 'r_test', emailSent: true })
  assert.equal(calls.length, 2)

  const email = calls.find((call) => call.url.includes('resend.com'))
  const emailBody = JSON.parse(email.options.body)
  assert.deepEqual(emailBody.to, ['support@pragmaticfox.com'])
  assert.equal(emailBody.reply_to, payload.email)

  const boards = calls.find((call) => call.url === inboxUrl)
  const report = JSON.parse(boards.options.body)
  assert.equal(report.action, 'report')
  assert.equal(report.app, 'AE Bridge')
  assert.equal(report.type, 'bug')
  assert.equal(report.title, payload.title)
  assert.equal(report.email, payload.email)
  assert.equal(report.key, undefined)

  calls.length = 0
  const featureResponse = await submitFeedback(new Request('https://example.com/api/feedback', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...payload, kind: 'feature' }),
  }), { ...env, RESEND_API_KEY: undefined })
  assert.equal(featureResponse.status, 200)
  assert.deepEqual(await featureResponse.json(), { ok: true, reportId: 'r_test', emailSent: false })
  assert.equal(calls.length, 1)
  assert.equal(JSON.parse(calls[0].options.body).type, 'feature')
} finally {
  globalThis.fetch = originalFetch
}

console.log('FEEDBACK WORKER TESTS PASSED')
