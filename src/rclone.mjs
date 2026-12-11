import {execFile} from 'node:child_process'
import {statfs} from 'node:fs/promises'
import {homedir} from 'node:os'
import path from 'node:path'
import {promisify} from 'node:util'
import {bundledExecutable} from './platform.mjs'

const exec = promisify(execFile)
export const rclone = process.env.REMOTES_RCLONE || bundledExecutable('rclone') || 'rclone'

export function command(args, options = {}) {
  return exec(rclone, ['--ask-password=false', ...args], {
    timeout: 45000,
    maxBuffer: 32 * 1024 * 1024,
    windowsHide: true,
    ...options
  })
}

export function errorMessage(error) {
  if (error.code === 'ENOENT') return 'Executable or path unavailable: ' + error.path
  if (error.killed) return 'rclone did not respond within 45 seconds.'
  return error.stderr?.trim() || error.message
}

export async function remotes() {
  const {stdout} = await command(['listremotes'])
  return stdout.split(/\r?\n/)
    .filter(line => line.endsWith(':'))
    .map(line => line.slice(0, -1))
}

export const local = dir => ({remote: null, dir})

function remoteDir(dir) {
  const normal = path.posix.normalize(dir)
  return normal === '.' ? '' : normal === '/' ? '/' : normal.replace(/\/$/, '')
}

export function endpoint(value, names, base = local(process.cwd())) {
  const absolute = path.isAbsolute(value)
  const home = value === '~' || value.startsWith('~/') ||
    (process.platform === 'win32' && value.startsWith('~\\'))
  const remote = !absolute && /^([^/]+?):(.*)$/s.exec(value)
  if (remote) {
    if (!names.includes(remote[1])) throw new Error('Unknown rclone remote: ' + remote[1])
    return {remote: remote[1], dir: remoteDir(remote[2])}
  }
  if (base.remote !== null && !absolute && !value.startsWith('~')) {
    return {...base, dir: remoteDir(path.posix.join(base.dir, value))}
  }
  if (home) value = path.join(homedir(), value.slice(2))
  return local(path.resolve(base.remote === null ? base.dir : homedir(), value))
}

export function location({remote, dir}) {
  return remote === null ? dir : remote + ':' + dir
}

export function child(place, name) {
  const join = place.remote === null ? path.join : path.posix.join
  return {...place, dir: join(place.dir, name)}
}

export function parent(place) {
  const dirname = place.remote === null ? path.dirname : path.posix.dirname
  const dir = dirname(place.dir)
  return {...place, dir: dir === '.' ? '' : dir}
}

export async function entries(place, signal) {
  const {stdout} = await command(['lsjson', '--', location(place)], {signal})
  return JSON.parse(stdout).sort((a, b) => Number(b.IsDir) - Number(a.IsDir) ||
    a.Name.localeCompare(b.Name, undefined, {numeric: true}))
}

export async function storage(place, signal) {
  if (place.remote === null) {
    const stats = await statfs(place.dir)
    return {free: stats.bavail * stats.bsize, total: stats.blocks * stats.bsize}
  }
  const {stdout} = await command(['about', '--json', '--', location(place)], {signal})
  return JSON.parse(stdout)
}
