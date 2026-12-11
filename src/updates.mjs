import {spawn} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {once} from 'node:events'
import {readFileSync} from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import {createInterface} from 'node:readline'
import {stateDir} from './transfers.mjs'

const repository = 'reubenduncan/remotes'
const releaseEndpoint = 'https://api.github.com/repos/' + repository + '/releases/latest'
const cacheFile = path.join(path.dirname(stateDir), 'remotes-update.json')
const checkInterval = 24 * 60 * 60 * 1000
const launcher = process.env.REMOTES_MANAGED_LAUNCHER
export const managedInstall = Boolean(launcher && path.isAbsolute(launcher))
export const installedVersion = 'v' + JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version

function versionParts(tag) {
  if (typeof tag !== 'string' || !/^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(tag)) return
  const parts = tag.slice(1).split('.').map(Number)
  if (parts.every(part => part <= 0xffffffff)) return parts
}

export function availableUpdate(release, {version = installedVersion, platform = process.platform,
  arch = process.arch} = {}) {
  if (!release || release.draft || release.prerelease) return null
  const candidate = versionParts(release.tag_name)
  const current = versionParts(version)
  if (!candidate || !current) return null
  const difference = candidate.map((part, index) => part - current[index]).find(Boolean)
  if (!(difference > 0)) return null

  const os = {darwin: 'macos', linux: 'linux', win32: 'windows'}[platform]
  const extension = platform === 'win32' ? 'zip' : 'tar.gz'
  const artifact = 'remotes-' + release.tag_name + '-' + os + '-' + arch + '.' + extension
  const assets = Array.isArray(release.assets) ? release.assets.filter(asset => asset?.state === 'uploaded') : []
  const asset = assets.find(item => item.name === artifact)
  const signed = ['SHA256SUMS', 'SHA256SUMS.sig'].every(name => assets.some(item => item.name === name))
  return {
    version: release.tag_name,
    notes: typeof release.body === 'string' ? release.body : '',
    url: 'https://github.com/' + repository + '/releases/tag/' + release.tag_name,
    size: Number.isSafeInteger(asset?.size) && asset.size > 0 ? asset.size : null,
    installable: Boolean(asset && signed)
  }
}

async function saveCache(file, cache) {
  const temp = file + '.' + randomUUID() + '.tmp'
  try {
    await fs.mkdir(path.dirname(file), {recursive: true, mode: 0o700})
    await fs.writeFile(temp, JSON.stringify(cache), {mode: 0o600})
    await fs.rename(temp, file)
  } finally {
    await fs.rm(temp, {force: true})
  }
}

export async function fetchLatestRelease({force = false, file = cacheFile, request = fetch} = {}) {
  const previous = await fs.readFile(file, 'utf8').then(JSON.parse).catch(() => ({})) ?? {}
  const now = Date.now()
  if (!force && now - previous.checkedAt < checkInterval) return previous.release ?? null

  const headers = {Accept: 'application/vnd.github+json'}
  if (previous.etag) headers['If-None-Match'] = previous.etag
  let cache = {...previous, checkedAt: now}
  try {
    const response = await request(releaseEndpoint, {
      headers, redirect: 'error', signal: AbortSignal.timeout(8000)
    })
    if (response.status === 404) {
      cache = {checkedAt: now, release: null}
    } else if (response.status !== 304) {
      if (!response.ok) throw new Error('GitHub update check returned HTTP ' + response.status + '.')
      cache = {checkedAt: now, etag: response.headers.get('etag'), release: await response.json()}
    }
    return cache.release ?? null
  } finally {
    await saveCache(file, cache).catch(() => {})
  }
}

export async function installUpdate(version, onProgress) {
  if (!managedInstall || !versionParts(version)) throw new Error('Use the Remotes installer to enable updates.')
  const child = spawn(launcher, ['--install-update', version], {
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true
  })
  const lines = createInterface({input: child.stdout})
  lines.on('line', line => {
    try { onProgress(JSON.parse(line)) } catch {}
  })
  let error = ''
  child.stderr.setEncoding('utf8').on('data', chunk => { error = (error + chunk).slice(-4000) })
  try {
    const [code] = await once(child, 'close')
    if (code !== 0) throw new Error(error.trim() || 'The update could not be installed.')
  } finally {
    lines.close()
  }
}
