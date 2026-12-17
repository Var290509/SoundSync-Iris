// Build-time dependency only. The portable app bundles the verified executable.
const { createHash } = require('node:crypto')
const { existsSync, readFileSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')

const version = '2026.11.2'
const expected = '555b46c85582461d189cac30d14ad05480d612613801be9f110b8ce08c5b2113'
const url = 'https://github.com/cloudflare/cloudflared/releases/download/' + version + '/cloudflared-windows-amd64.exe'
const target = join(__dirname, 'native', 'cloudflared.exe')

async function prepare() {
  const cached = existsSync(target)
  let bytes
  if (cached) {
    bytes = readFileSync(target)
  } else {
    const response = await fetch(url)
    if (!response.ok) throw new Error('Cloudflare helper download failed, HTTP ' + response.status)
    bytes = Buffer.from(await response.arrayBuffer())
  }
  if (createHash('sha256').update(bytes).digest('hex') !== expected) {
    throw new Error('Cloudflare helper SHA-256 mismatch. Check the download and any existing windows/native/cloudflared.exe.')
  }
  if (!cached) writeFileSync(target, bytes, { flag: 'wx' })
  console.log('Verified cloudflared ' + version)
}

prepare().catch(error => {
  console.error(error.message)
  process.exitCode = 1
})
