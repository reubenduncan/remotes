import fs from 'node:fs/promises'
import {tmpdir} from 'node:os'
import path from 'node:path'
import {command, errorMessage} from './rclone.mjs'
import {withTransferLock} from './transfers.mjs'

export async function listProviders(signal) {
  const {stdout} = await command(['config', 'providers'], {signal})
  return JSON.parse(stdout)
    .map(({Name: id, Description: label, Hide: hidden, Options: options}) =>
      ({id, label, hidden, options: options ?? []}))
    .sort((a, b) => a.label.localeCompare(b.label))
}

export function matchesProvider(filter, provider) {
  if (!filter || !provider) return true
  const exclude = filter.startsWith('!')
  return filter.slice(Number(exclude)).split(',').includes(provider) !== exclude
}

export function providerOptions(provider, selected) {
  const options = new Map()
  for (const option of provider.options) {
    // Bit 2 hides the option from the configurator. Bit 1 only hides its CLI flag.
    if (option.Hide & 2 || !matchesProvider(option.Provider, selected)) continue
    const earlier = options.get(option.Name)
    // rclone can report several descriptions for one setting when no S3 provider is selected.
    if (!earlier || (!selected && (!option.Provider || option.Provider.startsWith('!') && earlier.Provider))) {
      options.set(option.Name, option)
    }
  }
  return [...options.values()]
}

export function optionDefault(option) {
  return option.DefaultStr ?? String(option.Default ?? '')
}

export function isSecret(option) {
  if (option.Type === 'bool' || typeof option.Default === 'boolean') return false
  return Boolean(option.IsPassword || option.Sensitive ||
    /(?:^|_)(?:pass|password|secret|token|verification_code|auth_code|access_key|key_pem|private_key|credentials)(?:_|$)/i
      .test(option.Name))
}

async function configSnapshot(signal) {
  const {stdout} = await command(['config', 'file'], {signal})
  const filename = stdout.split('\n').filter(Boolean).at(-1)?.replace(/\r$/, '')
  if (!filename || !path.isAbsolute(filename)) throw new Error('rclone has no writable configuration file.')
  try {
    const target = await fs.realpath(filename)
    const stat = await fs.stat(target)
    if (!stat.isFile()) throw new Error('rclone needs a regular configuration file for this wizard.')
    return {target, mode: stat.mode & 0o777, contents: await fs.readFile(target)}
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    const existing = await fs.lstat(filename).catch(error => {
      if (error.code !== 'ENOENT') throw error
    })
    if (existing) throw new Error('The rclone configuration link has no target.')
    return {target: filename, mode: 0o600, contents: null}
  }
}

export async function prepareRemote(name, type, signal) {
  const snapshot = await configSnapshot(signal)
  signal?.throwIfAborted()
  const directory = await fs.mkdtemp(path.join(tmpdir(), 'remotes-config-'))
  const config = path.join(directory, 'rclone.conf')
  const draft = {name, type, snapshot, directory, config, current: {}}
  try {
    if (snapshot.contents) await fs.writeFile(config, snapshot.contents, {mode: 0o600})
    const {stdout} = await command(['--config', config, 'listremotes'], {signal})
    const names = stdout.split(/\r?\n/).filter(line => line.endsWith(':')).map(line => line.slice(0, -1))
    if (type && names.some(existing => existing.toLowerCase() === name.toLowerCase())) {
      throw new Error('A remote named ' + name + ' already exists.')
    }
    if (!type) {
      const {stdout} = await command(['--config', config, 'config', 'dump'], {signal})
      const saved = JSON.parse(stdout)
      if (!Object.hasOwn(saved, name)) {
        throw new Error('This remote is supplied outside the rclone configuration file.')
      }
      draft.current = saved[name]
    }
    return draft
  } catch (error) {
    await discardRemote(draft)
    throw error
  }
}

export async function applyRemoteForm(draft, form, options = {}) {
  options.signal?.throwIfAborted()
  // Retrying the form starts from the same snapshot, even after a partial rclone run.
  if (draft.snapshot.contents) await fs.writeFile(draft.config, draft.snapshot.contents, {mode: 0o600})
  else await fs.rm(draft.config, {force: true})
  const first = await configureRemote(draft, null, '', options)
  return advanceRemoteForm(draft, form, first, options)
}

export async function advanceRemoteForm(draft, form, response, options = {}) {
  while (form && response.State && response.Option && !response.Error) {
    const field = response.Option
    if (response.State === '*all-advanced' && field.Name === 'config_fs_advanced') {
      response = await configureRemote(draft, response, String(form.advanced), options)
      // Some versions offer advanced configuration again after the advanced fields.
      form.advanced = false
      continue
    }
    if (!response.State.startsWith('*all-set,') || !form.fields.has(field.Name)) break
    const changed = form.values.has(field.Name)
    const value = changed ? form.values.get(field.Name) : optionDefault(field)
    if (!value && field.Required) break
    response = await configureRemote(draft, response, value, {...options, keep: !changed})
  }
  return response
}

function scrub(message, value) {
  if (!message || !value) return message
  const quoted = JSON.stringify(value).slice(1, -1)
  return message.replaceAll(value, '••••').replaceAll(quoted, '••••')
}

async function obscure(value, signal) {
  const operation = command(['--log-level=NOTICE', 'obscure', '-'], {signal})
  operation.child.stdin.on('error', () => {})
  operation.child.stdin.end(value + '\n')
  const {stdout} = await operation
  return stdout.trim()
}

export async function configureRemote(draft, previous = null, answer = '', options = {}) {
  const {signal, onAuthUrl, keep = false} = options
  const secret = previous?.Option && isSecret(previous.Option)
  let value = answer
  try {
    signal?.throwIfAborted()
    // In --all mode rclone stores the result of static password fields verbatim.
    if (answer && !keep && previous?.Option?.IsPassword && previous.State.startsWith('*all-set,')) {
      value = await obscure(answer, signal)
    }
    const args = ['--config', draft.config, '--log-level=NOTICE', '--log-file=', 'config']
    if (previous) args.push('update', '--continue', '--', draft.name)
    else if (draft.type) args.push('create', '--all', '--non-interactive', '--', draft.name, draft.type)
    else args.push('update', '--all', '--non-interactive', '--', draft.name)
    const operation = command(args, {
      env: {...process.env, RCLONE_STATE: previous?.State || '', RCLONE_RESULT: value},
      signal,
      killSignal: 'SIGKILL',
      timeout: previous?.Option?.Name === 'config_is_local' && value === 'true' ? 300000 : 45000
    })
    if (onAuthUrl) {
      let pending = ''
      operation.child.stderr.setEncoding('utf8').on('data', chunk => {
        const lines = (pending + chunk).split('\n')
        pending = lines.pop()
        for (const entry of lines) {
          const url = entry.match(/https?:\/\/(?:localhost|127\.0\.0\.1):\d+\/auth\?\S+/)?.[0]
          if (url) onAuthUrl(url)
        }
      })
    }
    const closed = new Promise(resolve => operation.child.once('close', resolve))
    const {stdout} = await operation.finally(async () => {
      if (signal?.aborted) await closed
    })
    const result = JSON.parse(stdout)
    if (!result || typeof result.State !== 'string') throw new Error('Invalid configuration response from rclone.')
    if (secret) result.Error = scrub(scrub(result.Error, answer), value)
    return result
  } catch (error) {
    if (signal?.aborted) throw error
    let message = error.killed
      ? 'The rclone configuration step timed out.'
      : errorMessage(error)
    if (secret) message = scrub(scrub(message, answer), value)
    throw new Error(message)
  }
}

export async function discardRemote(draft) {
  await fs.rm(draft.directory, {recursive: true, force: true})
}

export async function saveRemote(draft, signal) {
  return withTransferLock(async () => {
    const contents = await fs.readFile(draft.config)
    const {target, mode, contents: original} = draft.snapshot
    const folder = path.dirname(target)
    await fs.mkdir(folder, {recursive: true, mode: 0o700})
    const stage = await fs.mkdtemp(path.join(folder, '.remotes-'))
    try {
      const file = path.join(stage, 'rclone.conf')
      await fs.writeFile(file, contents, {mode})
      const current = await configSnapshot(signal)
      if (current.target !== target ||
          (original === null ? current.contents !== null : !current.contents?.equals(original))) {
        throw new Error('The rclone configuration changed. Close the wizard and reopen it to edit the latest version.')
      }
      signal?.throwIfAborted()
      if (original?.equals(contents)) return
      await fs.chmod(file, current.mode)
      if (original === null) await fs.link(file, target)
      else await fs.rename(file, target)
    } finally {
      await fs.rm(stage, {recursive: true})
    }
  })
}
