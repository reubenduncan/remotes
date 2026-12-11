import assert from 'node:assert/strict'
import {execFile, spawn, spawnSync} from 'node:child_process'
import {once} from 'node:events'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {setTimeout} from 'node:timers/promises'
import {promisify} from 'node:util'
import test from 'node:test'

const exec = promisify(execFile)
const supported = process.platform === 'linux' && spawnSync('flock', ['--version']).status === 0 &&
  spawnSync('rclone', ['version']).status === 0
const backend = new URL('../src/transfers.mjs', import.meta.url).href

async function waitFor(check, message) {
  for (let attempts = 0; attempts < 200; attempts++) {
    const result = await check()
    if (result) return result
    await setTimeout(25)
  }
  assert.fail(message)
}

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'remotes-transfer-test-'))
  t.after(() => fs.rm(dir, {recursive: true}))
  const src = path.join(dir, 'src')
  const dst = path.join(dir, 'dst')
  const state = path.join(dir, 'state')
  const config = path.join(dir, 'rclone.conf')
  await Promise.all([fs.mkdir(src), fs.mkdir(dst), fs.writeFile(config, '')])
  const env = {...process.env, RCLONE_CONFIG: config, XDG_STATE_HOME: state}
  function readJob(id) {
    return fs.readFile(path.join(state, 'remotes', id + '.json'), 'utf8').then(JSON.parse)
  }
  async function start(source, destination, overwrite, kind = 'directory') {
    const {stdout} = await exec(process.execPath, ['--input-type=module', '-e', [
      'const {launch} = await import(' + JSON.stringify(backend) + ')',
      'const job = await launch(JSON.parse(process.argv[1]), JSON.parse(process.argv[2]), process.argv[3] === "true", process.argv[4])',
      'console.log(job.id)'
    ].join('\n'), JSON.stringify(source), JSON.stringify(destination), String(overwrite), kind], {env})
    return stdout.trim()
  }
  async function cancel(id) {
    const {stdout} = await exec(process.execPath, ['--input-type=module', '-e', [
      'const {requestCancellation} = await import(' + JSON.stringify(backend) + ')',
      'console.log(await requestCancellation(process.argv[1]))'
    ].join('\n'), id], {env})
    return JSON.parse(stdout)
  }
  async function finish(id) {
    return waitFor(async () => {
      const result = await readJob(id)
      return result.finishedAt && result
    }, 'Transfer did not finish: ' + id)
  }
  return {src, dst, config, state, env, start, cancel, readJob, finish}
}

const local = dir => ({remote: null, dir})

test('an upgrade keeps existing history and shares the previous transfer lock', {skip: !supported}, async t => {
  const {src, dst, state, env, start, finish} = await fixture(t)
  const previous = path.join(state, 'synchronise')
  const id = '00000000-0000-0000-0000-000000000001'
  await fs.mkdir(previous, {recursive: true})
  await fs.writeFile(path.join(previous, id + '.json'), JSON.stringify({
    id, source: local(src), destination: local(dst), createdAt: 0, phase: 'done'
  }))
  await fs.writeFile(path.join(previous, id + '.log'), 'Previous transfer output\n')
  await fs.writeFile(path.join(previous, 'transfer.lock'), '')

  const {stdout} = await exec(process.execPath, ['--input-type=module', '-e', [
    'const {jobs, recentLog} = await import(' + JSON.stringify(backend) + ')',
    'const history = await jobs()',
    'console.log(JSON.stringify({ids: history.map(job => job.id), log: await recentLog(history[0].id)}))'
  ].join('\n')], {env})
  assert.deepEqual(JSON.parse(stdout), {ids: [id], log: ['Previous transfer output']})
  const next = path.join(state, 'remotes')
  assert.equal(await fs.realpath(next), previous)
  assert.equal((await fs.stat(path.join(next, 'transfer.lock'))).ino,
    (await fs.stat(path.join(previous, 'transfer.lock'))).ino)

  await fs.writeFile(path.join(src, 'new.txt'), 'new transfer')
  const result = await finish(await start(local(src), local(dst), false))
  assert.equal(result.phase, 'done', result.error)
  assert.equal(await fs.readFile(path.join(dst, 'new.txt'), 'utf8'), 'new transfer')
  assert((await fs.stat(path.join(previous, result.id + '.json'))).isFile())
})

test('a detached copy protects existing files, and opt-in copies newer versions', {skip: !supported}, async t => {
  const {src, dst, start, finish} = await fixture(t)
  const sharedSource = path.join(src, 'shared.txt')
  const sharedTarget = path.join(dst, 'shared.txt')
  const newerTarget = path.join(dst, 'newer.txt')
  const older = new Date('2024-01-01T00:00:00Z')
  const newer = new Date('2024-02-01T00:00:00Z')
  await Promise.all([
    fs.writeFile(sharedSource, 'new source'),
    fs.writeFile(sharedTarget, 'old destination'),
    fs.writeFile(path.join(src, 'newer.txt'), 'old source'),
    fs.writeFile(newerTarget, 'new destination'),
    fs.writeFile(path.join(dst, 'keep.txt'), 'destination only'),
    fs.writeFile(path.join(src, 'missing.txt'), 'copy this'),
    fs.mkdir(path.join(src, 'empty'))
  ])
  await Promise.all([
    fs.utimes(sharedSource, newer, newer),
    fs.utimes(sharedTarget, older, older),
    fs.utimes(path.join(src, 'newer.txt'), older, older),
    fs.utimes(newerTarget, newer, newer)
  ])

  const safeCopy = await finish(await start(local(src), local(dst), false))
  assert.equal(safeCopy.phase, 'done', safeCopy.error)
  assert.equal(await fs.readFile(sharedTarget, 'utf8'), 'old destination')
  assert.equal(await fs.readFile(path.join(dst, 'missing.txt'), 'utf8'), 'copy this')
  assert((await fs.stat(path.join(dst, 'empty'))).isDirectory())

  const permittedCopy = await finish(await start(local(src), local(dst), true))
  assert.equal(permittedCopy.phase, 'done', permittedCopy.error)
  assert.equal(await fs.readFile(sharedTarget, 'utf8'), 'new source')
  assert.equal(await fs.readFile(newerTarget, 'utf8'), 'new destination')
  assert.equal(await fs.readFile(path.join(dst, 'keep.txt'), 'utf8'), 'destination only')
  assert.equal(await fs.readFile(sharedSource, 'utf8'), 'new source')
})

test('local destinations protect a symlink and its target, including through an alias', {skip: !supported}, async t => {
  const {src, dst, env, start, finish} = await fixture(t)
  const target = path.join(dst, 'original.txt')
  const link = path.join(dst, 'same.txt')
  await fs.writeFile(target, 'keep this')
  await fs.symlink('original.txt', link)
  await fs.writeFile(path.join(src, 'same.txt'), 'copy this')
  await exec('rclone', ['config', 'create', 'backup', 'alias', 'remote=' + dst], {env})
  for (const destination of [local(dst), {remote: 'backup', dir: ''}]) {
    const result = await finish(await start(local(src), destination, false))
    assert.equal(result.phase, 'failed')
    assert.match(result.error, /symlink or special file/)
    assert.equal(await fs.readlink(link), 'original.txt')
    assert.equal(await fs.readFile(target, 'utf8'), 'keep this')
  }
})

test('an rclone remote can copy in both directions', {skip: !supported}, async t => {
  const {src, dst, env, start, finish} = await fixture(t)
  await exec('rclone', ['config', 'create', 'backup', 'alias', 'remote=' + dst], {env})
  const backup = {remote: 'backup', dir: ''}
  await fs.writeFile(path.join(src, 'out.txt'), 'upload')
  const upload = await finish(await start(local(src), backup, false))
  assert.equal(upload.phase, 'done', upload.error)
  assert.equal(await fs.readFile(path.join(dst, 'out.txt'), 'utf8'), 'upload')

  await fs.writeFile(path.join(dst, 'in.txt'), 'download')
  const download = await finish(await start(backup, local(src), false))
  assert.equal(download.phase, 'done', download.error)
  assert.equal(await fs.readFile(path.join(src, 'in.txt'), 'utf8'), 'download')
})

test('single-file copies keep their names and protect existing files in both directions', {skip: !supported}, async t => {
  const {src, dst, env, start, finish} = await fixture(t)
  const name = '-report with spaces.txt'
  const file = path.join(src, name)
  const remoteFile = {remote: 'backup', dir: name}
  const destination = path.join(dst, name)
  await exec('rclone', ['config', 'create', 'backup', 'alias', 'remote=' + dst], {env})
  await fs.writeFile(file, 'new version')
  await fs.writeFile(path.join(src, 'unselected.txt'), 'leave this')
  await fs.writeFile(destination, 'previous')
  await fs.utimes(destination, new Date(0), new Date(0))

  const protectedCopy = await finish(await start(local(file), remoteFile, false, 'file'))
  assert.equal(protectedCopy.phase, 'done', protectedCopy.error)
  assert.equal(await fs.readFile(destination, 'utf8'), 'previous')
  const approved = await finish(await start(local(file), remoteFile, true, 'file'))
  assert.equal(approved.phase, 'done', approved.error)
  assert.equal(await fs.readFile(destination, 'utf8'), 'new version')
  assert.deepEqual(await fs.readdir(dst), [name])
  assert.equal(await fs.readFile(file, 'utf8'), 'new version')

  const download = await finish(await start(remoteFile, local(path.join(src, 'download', name)), false, 'file'))
  assert.equal(download.phase, 'done', download.error)
  assert.equal(await fs.readFile(path.join(src, 'download', name), 'utf8'), 'new version')

  await fs.rename(destination, path.join(dst, 'target.txt'))
  await fs.symlink('target.txt', destination)
  const linkCopy = await finish(await start(local(file), remoteFile, false, 'file'))
  assert.equal(linkCopy.phase, 'failed')
  assert.match(linkCopy.error, /not a regular file/)
  assert.equal(await fs.readlink(destination), 'target.txt')
  assert.equal(await fs.readFile(path.join(dst, 'target.txt'), 'utf8'), 'new version')
})

test('a selected empty folder is created under its name', {skip: !supported}, async t => {
  const {src, dst, env, start, finish} = await fixture(t)
  await fs.mkdir(path.join(src, 'selected folder'))
  await exec('rclone', ['config', 'create', 'backup', 'alias', 'remote=' + dst], {env})
  const result = await finish(await start(local(path.join(src, 'selected folder')),
    {remote: 'backup', dir: 'selected folder'}, false))
  assert.equal(result.phase, 'done', result.error)
  assert.deepEqual(await fs.readdir(dst), ['selected folder'])
  assert.deepEqual(await fs.readdir(path.join(dst, 'selected folder')), [])
})

test('a queued transfer can be cancelled before the lock becomes available', {skip: !supported}, async t => {
  const {src, dst, state, start, cancel, readJob, finish} = await fixture(t)
  const locks = path.join(state, 'remotes')
  await fs.mkdir(locks, {recursive: true})
  const holder = spawn('flock', [path.join(locks, 'transfer.lock'), 'cat'])
  const closed = once(holder, 'close')
  try {
    const locked = once(holder.stdout, 'data')
    holder.stdin.write('ready\n')
    await locked
    await fs.writeFile(path.join(src, 'queued.txt'), 'leave at the source')
    const id = await start(local(src), local(dst), false)
    await waitFor(async () => (await readJob(id)).phase === 'queued', 'Transfer did not queue')
    assert.equal(await cancel(id), true)
    assert.equal((await finish(id)).phase, 'cancelled')
    assert.deepEqual(await fs.readdir(dst), [])
  } finally {
    holder.stdin.end()
    await closed
  }
})

test('cancelling a running copy stops rclone and lets the next copy run', {skip: !supported}, async t => {
  const {src, dst, state, env, start, cancel, finish} = await fixture(t)
  env.RCLONE_BWLIMIT = '128k'
  const file = path.join(src, 'slow.bin')
  const preserved = path.join(dst, 'keep.txt')
  await fs.writeFile(file, Buffer.alloc(1024 * 1024, 5))
  await fs.writeFile(preserved, 'keep this')
  const id = await start(local(file), local(path.join(dst, 'slow.bin')), false, 'file')
  const log = path.join(state, 'remotes', id + '.log')
  await waitFor(async () => {
    const text = await fs.readFile(log, 'utf8').catch(error => {
      if (error.code !== 'ENOENT') throw error
      return ''
    })
    return text.split('\n').slice(0, -1).some(line => {
      const stats = JSON.parse(line).stats
      return stats?.bytes > 0 && stats.bytes < stats.totalBytes
    })
  }, 'rclone did not report a copy in progress')
  assert.equal(await cancel(id), true)
  assert.equal((await finish(id)).phase, 'cancelled')
  assert.equal(await cancel(id), false)
  assert.equal((await fs.stat(file)).size, 1024 * 1024)
  assert.equal(await fs.readFile(preserved, 'utf8'), 'keep this')

  const nextSource = path.join(src, 'fast.txt')
  const nextDestination = path.join(dst, 'fast.txt')
  await fs.writeFile(nextSource, 'copy after cancellation')
  const next = await finish(await start(local(nextSource), local(nextDestination), false, 'file'))
  assert.equal(next.phase, 'done', next.error)
  assert.equal(await fs.readFile(nextDestination, 'utf8'), 'copy after cancellation')
})
