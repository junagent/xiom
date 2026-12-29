import { test } from 'node:test'
import assert from 'node:assert/strict'
import { scanText } from '../scripts/scan-secrets.mjs'

const token = (prefix, body) => [prefix, body].join('')

test('扫描常见供应商 token 形态', () => {
  const samples = [
    token('AIza', 'A'.repeat(30)),
    token('glpat-', 'A'.repeat(24)),
    token('sk_live_', 'A'.repeat(24)),
    `SG.${'A'.repeat(20)}.${'B'.repeat(20)}`,
    token('SK', 'a'.repeat(32)),
    token('npm_', 'A'.repeat(36)),
    token('pypi-', 'A'.repeat(24)),
    token('hf_', 'A'.repeat(24)),
    token('r8_', 'A'.repeat(24)),
    token('vercel_', 'A'.repeat(24)),
  ]
  const found = scanText(samples.join('\n')).secrets.map(({ name }) => name)
  assert.deepEqual(found, [
    'Google API key', 'GitLab token', 'Stripe secret key', 'SendGrid API key',
    'Twilio API key', 'npm access token', 'PyPI API token', 'Hugging Face token',
    'Replicate API token', 'Vercel token',
  ])
})

test('占位符、短值和示例文本不会被视为真实密钥', () => {
  const fixture = [
    'AIza<google-api-key>',
    'sk_live_<stripe-secret>',
    'glpat-<gitlab-token>',
    'hf_example',
    'Bearer <token>',
    'x-api-key: ${API_KEY}',
    'pypi-short',
  ].join('\n')
  assert.deepEqual(scanText(fixture).secrets, [])
})

test('既有凭据形态仍保持拦截', () => {
  const fixture = [
    token('ghp_', 'A'.repeat(24)),
    token('xoxb-', 'A'.repeat(16)),
    token('AKIA', 'A'.repeat(16)),
    ['-----BEGIN ', 'RSA PRIVATE KEY-----'].join(''),
  ].join('\n')
  assert.deepEqual(scanText(fixture).secrets.map(({ name }) => name), [
    'GitHub token', 'AWS access key id', 'Slack token', 'private key block',
  ])
})
