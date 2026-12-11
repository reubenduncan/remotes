import {execFile, spawn} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {once} from 'node:events'
import fs from 'node:fs/promises'
import {homedir} from 'node:os'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {promisify} from 'node:util'
import {bundledExecutable} from './platform.mjs'
import {child, command, errorMessage, local, location, parent, rclone} from './rclone.mjs'

const defaultStateHome = process.platform === 'win32'
  ? process.env.LOCALAPPDATA || path.join(homedir(), 'AppData', 'Local')
  : process.platform === 'darwin' ? path.join(homedir(), 'Library', 'Application Support')
    : path.join(homedir(), '.local', 'state')
export const stateDir = path.resolve(process.env.XDG_STATE_HOME || defaultStateHome, 'remotes')
const lockPath = path.join(stateDir, 'transfer.lock')
const lockHelper = process.env.REMOTES_LOCK_HELPER || bundledExecutable('remotes-lock')
const cli = fileURLToPath(new URL('./cli.mjs', import.meta.url))
const exec = promisify(execFile)
const idPattern = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i
const jobFile = id => path.join(stateDir, id + '.json')
const logFile = id => path.join(stateDir, id + '.log')
const cancelFile = id => path.join(stateDir, id + '.cancel')
const cancelled = new Error('Transfer cancelled.')
export const inProgress = job => ['starting', 'queued', 'running', 'cancelling'].includes(job.phase)
export const canCancel = job => job?.cancellable === true && inProgress(job) && job.phase !== 'cancelling'

async function linkPreviousState() {
  const previousName = 'synchronise'
  try {
    await fs.lstat(stateDir)
    return
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  try {
    const previous = await fs.stat(path.join(path.dirname(stateDir), previousName))
    if (!previous.isDirectory()) return
    // Keep the previous lock and job files in place while older workers can still use them.
    await fs.symlink(previousName, stateDir, 'dir')
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'EEXIST') throw error
  }
}

let stateLink
function stateReady() {
  stateLink ??= linkPreviousState().catch(error => {
    stateLink = undefined
    throw error
  })
  return stateLink
}

async function save(job) {
  const temp = jobFile(job.id) + '.' + process.pid + '.tmp'
  await fs.writeFile(temp, JSON.stringify(job), {mode: 0o600})
  await fs.rename(temp, jobFile(job.id))
}

async function readJob(id) {
  if (!idPattern.test(id)) throw new Error('Invalid transfer ID')
  return JSON.parse(await fs.readFile(jobFile(id), 'utf8'))
}

async function cancellationRequested(id) {
  try {
    await fs.access(cancelFile(id))
    return true
  } catch (error) {
    if (error.code === 'ENOENT') return false
    throw error
  }
}

export async function requestCancellation(id) {
  await stateReady()
  const job = await readJob(id)
  if (!canCancel(job) || job.pid && !await isAlive(job)) return false
  // The worker reads the request and stops its own children, even after the TUI exits.
  await fs.writeFile(cancelFile(id), '', {flag: 'a', mode: 0o600})
  const current = await readJob(id)
  if (inProgress(current)) return true
  await fs.rm(cancelFile(id), {force: true})
  return current.phase === 'cancelled'
}

function stopOnAbort(child, signal, killSignal = 'SIGTERM') {
  if (!signal) return () => {}
  let escalation
  function stop() {
    if (!child.kill(killSignal)) return
    escalation = setTimeout(() => child.kill('SIGKILL'), 3000)
    escalation.unref()
  }
  if (signal.aborted) stop()
  else signal.addEventListener('abort', stop, {once: true})
  return () => {
    signal.removeEventListener('abort', stop)
    clearTimeout(escalation)
  }
}

export async function withTransferLock(task, {wait = false, signal} = {}) {
  await stateReady()
  await fs.mkdir(stateDir, {recursive: true, mode: 0o700})
  signal?.throwIfAborted()
  if (lockHelper) {
    const child = spawn(lockHelper, ['hold', lockPath, wait ? 'wait' : 'try'], {
      stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true
    })
    child.stdin.on('error', () => {})
    const closed = once(child, 'close')
    const stop = stopOnAbort(child, signal)
    try {
      const [result] = await Promise.race([once(child.stdout, 'data').then(() => ['locked']), closed])
      signal?.throwIfAborted()
      if (result === 75) throw new Error('A transfer or remote settings change is in progress.')
      if (result !== 'locked') throw new Error('Could not acquire the transfer lock.')
      stop()
      return await task()
    } finally {
      child.stdin.end()
      await closed.finally(stop)
    }
  }
  requireLockSupport()
  const lock = await fs.open(lockPath, 'a', 0o600)
  try {
    const flags = wait ? [] : ['--nonblock', '--conflict-exit-code', '75']
    // flock acts on the open file description shared with this process.
    const acquire = spawn('flock', ['--exclusive', ...flags, '3'], {
      stdio: ['ignore', 'ignore', 'ignore', lock.fd]
    })
    const stop = stopOnAbort(acquire, signal)
    const [code] = await once(acquire, 'close').finally(stop)
    signal?.throwIfAborted()
    if (code === 75) throw new Error('A transfer or remote settings change is in progress.')
    if (code !== 0) throw new Error('Could not acquire the transfer lock.')
    return await task(lock.fd)
  } finally {
    await lock.close()
  }
}

function requireLockSupport() {
  if (!lockHelper && process.platform !== 'linux') {
    throw new Error('The remotes-lock helper is required on this platform. Use the release package or set REMOTES_LOCK_HELPER.')
  }
}

async function realPath(dir) {
  try {
    return await fs.realpath(dir)
  } catch (error) {
    const previous = path.dirname(dir)
    if (error.code !== 'ENOENT' || previous === dir) throw error
    return path.join(await realPath(previous), path.basename(dir))
  }
}

async function overlap(a, b) {
  if (a.remote !== b.remote) return false
  if (a.remote === null) {
    const [first, second] = await Promise.all([realPath(a.dir), realPath(b.dir)])
    return [path.relative(first, second), path.relative(second, first)].some(relative =>
      relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative))
  }
  const first = a.dir.replace(/\/$/, '')
  const second = b.dir.replace(/\/$/, '')
  return !first || !second || first === second ||
    first.startsWith(second + '/') || second.startsWith(first + '/')
}

async function lstatIfPresent(file) {
  try {
    return await fs.lstat(file)
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return undefined
    throw error
  }
}

async function checkLocalDestination(source, destination, isFile, signal) {
  const root = await lstatIfPresent(destination.dir)
  if (!root) return
  if (isFile) {
    if (!root.isFile()) throw new Error('Destination is not a regular file: ' + destination.dir)
    return
  }
  if (!root.isDirectory()) throw new Error('Destination is not a regular directory: ' + destination.dir)
  // The local backend can omit symlinks and special files from transfer listings.
  // A collision can modify a path that rclone's existing-file check did not see.
  const folders = [destination.dir]
  while (folders.length) {
    const folder = await fs.opendir(folders.pop())
    for await (const entry of folder) {
      signal.throwIfAborted()
      const file = path.join(folder.path, entry.name)
      if (entry.isDirectory()) {
        folders.push(file)
      } else if (!entry.isFile()) {
        const sourceEntry = source.remote === null
          ? await lstatIfPresent(path.join(source.dir, path.relative(destination.dir, file)))
          : undefined
        if (source.remote !== null || sourceEntry) {
          throw new Error('Destination contains a symlink or special file in the copy path: ' + file)
        }
      }
    }
  }
}

function runCopyCommand(args, signal) {
  signal.throwIfAborted()
  const operation = command(args)
  return operation.finally(stopOnAbort(operation.child, signal, 'SIGINT'))
}

async function resolveLocalBackend(place, isFile, signal) {
  if (place.remote === null) return place
  // Resolving an existing file as a backend can report its parent as the root.
  const directory = isFile ? parent(place) : place
  const {stdout} = await runCopyCommand(['backend', 'features', '--', location(directory)], signal)
  const backend = JSON.parse(stdout)
  if (!backend.String?.startsWith('Local file system at ') || typeof backend.Root !== 'string') return place
  const resolved = local(path.resolve(backend.Root))
  return isFile ? child(resolved, path.posix.basename(place.dir)) : resolved
}

async function validate(source, destination, isFile, signal) {
  const checkedSource = await resolveLocalBackend(source, isFile, signal)
  const checkedDestination = await resolveLocalBackend(destination, isFile, signal)
  if (await overlap(checkedSource, checkedDestination)) {
    throw new Error('Choose source and destination paths that do not overlap.')
  }
  let validSource
  if (source.remote === null) {
    const stat = await fs.stat(source.dir)
    validSource = isFile ? stat.isFile() : stat.isDirectory()
  } else {
    const {stdout} = await runCopyCommand(['lsjson', '--stat', '--', location(source)], signal)
    validSource = JSON.parse(stdout)?.IsDir === !isFile
  }
  if (!validSource) throw new Error(isFile ? 'Choose a source file.' : 'Choose a source directory.')
  if (checkedDestination.remote === null) {
    await checkLocalDestination(checkedSource, checkedDestination, isFile, signal)
  }
}

export async function launch(source, destination, overwrite = false, kind = 'directory') {
  requireLockSupport()
  if (await overlap(source, destination)) throw new Error('Choose source and destination paths that do not overlap.')
  await stateReady()
  await fs.mkdir(stateDir, {recursive: true, mode: 0o700})
  const job = {
    id: randomUUID(), source, destination, kind, overwrite: overwrite === true,
    phase: 'starting', createdAt: Date.now(), cancellable: true
  }
  await save(job)
  const worker = spawn(process.execPath, [cli, '--worker', job.id], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true
  })
  try {
    await once(worker, 'spawn')
    worker.unref()
  } catch (error) {
    await save({...job, phase: 'failed', error: errorMessage(error)})
    throw error
  }
  return job
}

async function copy(job, lockFd, signal) {
  const isFile = job.kind === 'file'
  await validate(job.source, job.destination, isFile, signal)
  const {stdout: flags} = await runCopyCommand(['help', 'flags'], signal)
  const optional = []
  if (/\s--no-update-dir-modtime\s/.test(flags)) optional.push('--no-update-dir-modtime')
  if (/\s--inplace\s/.test(flags)) optional.push('--inplace=false')
  const policy = job.overwrite === true
    ? ['--update', '--ignore-existing=false', '--immutable=false']
    : ['--ignore-existing', '--immutable', '--update=false']
  const copyCommand = isFile ? ['copyto'] : ['copy', '--create-empty-src-dirs']
  const args = [
    '--ask-password=false', ...copyCommand, '--no-update-modtime',
    '--no-traverse=false', '--no-check-dest=false', '--ignore-times=false', '--size-only=false',
    '--copy-links=false', '--links=false', '--metadata=false',
    '--use-json-log', '--stats=1s', '--stats-one-line', '--stats-log-level=NOTICE',
    '--log-level=NOTICE', ...optional, ...policy, '--', location(job.source), location(job.destination)
  ]
  const log = await fs.open(logFile(job.id), 'a', 0o600)
  try {
    // copy preserves empty subfolders but may skip creating an empty root.
    if (!isFile) await runCopyCommand(['mkdir', '--', location(job.destination)], signal)
    signal.throwIfAborted()
    const stdio = ['ignore', log.fd, log.fd]
    if (lockFd !== undefined) stdio.push(lockFd)
    const transfer = spawn(rclone, args, {stdio, windowsHide: true})
    const stop = stopOnAbort(transfer, signal, 'SIGINT')
    const [code, termination] = await once(transfer, 'close').finally(stop)
    signal.throwIfAborted()
    if (code !== 0) throw new Error('rclone exited with ' + (termination || 'status ' + code))
  } finally {
    await log.close()
  }
}

async function processIdentity(pid) {
  if (process.platform === 'linux') {
    const contents = await fs.readFile('/proc/' + pid + '/stat', 'utf8')
    const [state, ...rest] = contents.slice(contents.lastIndexOf(') ') + 2).split(' ')
    return state === 'Z' ? undefined : rest[18]
  }
  const {stdout} = await exec(lockHelper, ['identity', String(pid)], {windowsHide: true})
  return stdout.trim() || undefined
}

export async function work(id, alreadyLocked = false) {
  await stateReady()
  const job = await readJob(id)
  if (job.phase !== (alreadyLocked ? 'queued' : 'starting')) throw new Error('This transfer has already started')

  const controller = new AbortController()
  const {signal} = controller
  async function pollCancellation() {
    try {
      if (await cancellationRequested(id)) controller.abort(cancelled)
    } catch (error) {
      controller.abort(error)
    }
  }
  const timer = setInterval(pollCancellation, 200)
  try {
    const identity = await processIdentity(process.pid)
    const active = {...job, pid: process.pid, identity}
    async function finishCopy(lockFd) {
      await pollCancellation()
      signal.throwIfAborted()
      await save({...active, phase: 'running'})
      await copy(active, lockFd, signal)
      await save({...active, phase: 'done', finishedAt: Date.now()})
    }
    if (alreadyLocked) {
      await finishCopy()
    } else {
      await save({...active, phase: 'queued'})
      await pollCancellation()
      await withTransferLock(finishCopy, {wait: true, signal})
    }
  } catch (error) {
    await save(signal.reason === cancelled
      ? {...job, phase: 'cancelled', finishedAt: Date.now()}
      : {...job, phase: 'failed', error: errorMessage(signal.reason ?? error), finishedAt: Date.now()})
  } finally {
    clearInterval(timer)
    await fs.rm(cancelFile(id), {force: true}).catch(() => {})
  }
}

async function isAlive(job) {
  try {
    const identity = await processIdentity(job.pid)
    return identity !== undefined && identity === job.identity
  } catch (error) {
    return error.code !== 'ENOENT' && error.code !== 'ESRCH' && error.code !== 3
  }
}

export async function jobs() {
  await stateReady()
  let files
  try {
    files = await fs.readdir(stateDir)
  } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
  const list = await Promise.all(files.filter(file => file.endsWith('.json') &&
    idPattern.test(file.slice(0, -5))).map(async file => {
    const job = JSON.parse(await fs.readFile(path.join(stateDir, file), 'utf8'))
    if (job.phase === 'starting' && Date.now() - job.createdAt > 15000 ||
        job.pid && inProgress(job) && !await isAlive(job)) {
      return {...job, phase: 'interrupted'}
    }
    if (canCancel(job) && await cancellationRequested(file.slice(0, -5))) return {...job, phase: 'cancelling'}
    return job
  }))
  return list.sort((a, b) => b.createdAt - a.createdAt)
}

export async function recentLog(id) {
  if (!idPattern.test(id)) return []
  await stateReady()
  let file
  try {
    file = await fs.open(logFile(id), 'r')
    const {size} = await file.stat()
    const data = Buffer.alloc(Math.min(size, 16000))
    const {bytesRead} = await file.read(data, 0, data.length, size - data.length)
    const lines = data.subarray(0, bytesRead).toString('utf8').split('\n').filter(Boolean)
    return size === data.length ? lines : lines.slice(1)
  } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  } finally {
    await file?.close()
  }
}
