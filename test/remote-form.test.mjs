import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {once} from 'node:events'
import fs from 'node:fs/promises'
import {createServer} from 'node:http'
import {tmpdir} from 'node:os'
import path from 'node:path'
import {PassThrough} from 'node:stream'
import {stripVTControlCharacters} from 'node:util'
import {setTimeout} from 'node:timers/promises'
import {after, test} from 'node:test'
import {createElement as h, useState} from 'react'
import {render} from 'ink'

const root = await fs.mkdtemp(path.join(tmpdir(), 'remotes-form-test-'))
process.env.XDG_STATE_HOME = path.join(root, 'state')
after(() => fs.rm(root, {recursive: true, force: true}))
const {command, rclone, remotes} = await import('../src/rclone.mjs')
const {listProviders, providerOptions} = await import('../src/remote-config.mjs')
const {chooseOption, optionChoices, startOptionEdit} = await import('../src/remote-fields.mjs')
const {RemoteWizard} = await import('../src/remote-wizard.mjs')
const {Settings} = await import('../src/settings.mjs')
const supported = process.platform === 'linux' && spawnSync('flock', ['--version']).status === 0 &&
  spawnSync(rclone, ['version']).status === 0
const providers = supported ? await listProviders() : []
const oneDrive = providers.find(provider => provider.id === 'onedrive')
const testDriveID = 'b!' + 'team-drive-'.repeat(12) + 'second-drive-suffix'
const down = '\x1b[B'
const enter = '\r'
const continueForm = '\x13'

function terminal(t, view) {
  const stdin = new PassThrough()
  stdin.isTTY = true
  stdin.ref = stdin.unref = stdin.setRawMode = () => {}
  const stdout = new PassThrough()
  stdout.columns = 90
  let frame = ''
  let controls = []
  let saved
  stdout.on('data', chunk => { frame = stripVTControlCharacters(String(chunk)) })
  const ui = render(view({
    onControls: keys => { controls = keys },
    onClose: () => ui.unmount(),
    onSaved: name => { saved = name }
  }), {stdin, stdout, stderr: stdout, debug: true, exitOnCtrlC: false, patchConsole: false})
  t.after(() => ui.unmount())

  async function waitFor(check, description) {
    const deadline = Date.now() + 6000
    while (Date.now() < deadline) {
      if (check()) return
      await setTimeout(20)
    }
    assert.fail('Expected ' + description + '\n' + frame + '\n' + controls.join('  '))
  }
  return {
    async key(input) {
      // Ink can paint a frame before the input handler commits.
      await setTimeout(25)
      stdin.write(input)
    },
    expect: (...text) => waitFor(() => text.every(value => frame.includes(value) || controls.includes(value)),
      text.join(' and ')),
    saved: name => waitFor(() => saved === name, 'the remote to be saved'),
    frame: () => frame,
    close: () => ui.unmount()
  }
}

function wizard(t, {remote, names = []} = {}) {
  return terminal(t, callbacks => h(RemoteWizard, {
    remote, names, width: 90, height: 22, active: true, accent: 'cyan', ...callbacks
  }))
}

function settings(t, names, options = {}) {
  return terminal(t, callbacks => {
    function Fixture() {
      const [list, setList] = useState(names)
      return h(Settings, {
        names: list, width: 90, height: 22, active: true, accent: 'cyan', muted: 'gray',
        update: {phase: 'current'}, updateStatus: 'Up to date.',
        onQuit: callbacks.onClose,
        onReload: async () => {
          const current = await remotes()
          setList(current)
          return current
        },
        ...callbacks, ...options
      })
    }
    return h(Fixture)
  })
}

async function readConfig() {
  return JSON.parse((await command(['config', 'dump'])).stdout)
}

test('the chosen OneDrive example supplies the entire value to the input', () => {
  const option = {Name: 'config_driveid', Default: 'first-drive', Examples: [
    {Value: 'first-drive', Help: 'First drive'}, {Value: testDriveID, Help: 'Team Documents'}
  ]}
  const choices = optionChoices(option)
  const initial = startOptionEdit(option, choices)
  assert.equal(initial.editor.text.join(''), 'first-drive')
  const selected = chooseOption(choices, initial.selected, 1)
  assert.equal(selected.editor.text.join(''), testDriveID)
  assert.equal(selected.selected, 1)
})

test('provider forms show the applicable fields and keep CLI-only visibility independent', () => {
  const backend = {options: [
    {Name: 'provider'}, {Name: 'region', Provider: 'AWS'}, {Name: 'region', Provider: '!AWS'},
    {Name: 'aws_only', Provider: 'AWS', Hide: 1}, {Name: 'internal', Hide: 2}
  ]}
  assert.deepEqual(providerOptions(backend, 'AWS').map(field => field.Name), ['provider', 'region', 'aws_only'])
  assert.deepEqual(providerOptions(backend, 'Other').map(field => field.Name), ['provider', 'region'])
  assert.equal(providerOptions(backend, 'Other').find(option => option.Name === 'region').Provider, '!AWS')
  assert.equal(providerOptions(backend, '').filter(option => option.Name === 'region').length, 1)
})

test('Add and Edit save values from the form only after confirmation', {skip: !supported}, async t => {
  process.env.RCLONE_CONFIG = path.join(root, 'add-edit.conf')
  const destination = path.join(root, 'destination')
  const changed = path.join(root, 'edited')
  const add = wizard(t)
  await add.expect('Remote name')
  await add.key('branch-test')
  await add.key(enter)
  await add.expect('Provider · type to filter')
  await add.key('alias')
  await add.expect('alias')
  await add.key(enter)
  await add.expect('Required', 'Ctrl+S Continue')
  await add.key(enter)
  await add.expect('Remote (required)')
  await add.key(destination)
  await add.key(enter)
  await add.expect(destination, 'Ctrl+S Continue')
  await add.key(continueForm)
  await add.expect('Save remote branch-test?')
  await assert.rejects(fs.stat(process.env.RCLONE_CONFIG), {code: 'ENOENT'})
  await add.key(enter)
  await add.saved('branch-test')
  assert.equal((await readConfig())['branch-test'].remote, destination)
  add.close()

  const edit = wizard(t, {remote: 'branch-test'})
  await edit.expect(destination, 'Ctrl+S Continue')
  await edit.key(enter)
  await edit.expect('Remote (required)')
  await edit.key('\x15')
  await edit.key(changed)
  await edit.key(enter)
  await edit.expect(changed, 'Ctrl+S Continue')
  await edit.key(continueForm)
  await edit.expect('Save remote branch-test?')
  assert.equal((await readConfig())['branch-test'].remote, destination)
  await edit.key(enter)
  await edit.saved('branch-test')
  assert.equal((await readConfig())['branch-test'].remote, changed)
})

test('Settings keeps the remote list in view while opening forms and checking for updates', {
  skip: !supported
}, async t => {
  process.env.RCLONE_CONFIG = path.join(root, 'settings.conf')
  const first = path.join(root, 'first-1')
  const second = path.join(root, 'second-2')
  await fs.mkdir(first)
  await fs.mkdir(second)
  await fs.writeFile(process.env.RCLONE_CONFIG, [
    '[first]', 'type = alias', 'remote = ' + first,
    '[second]', 'type = alias', 'remote = ' + second, ''
  ].join('\n'))
  let checks = 0
  const ui = settings(t, ['first', 'second'], {
    update: {phase: 'available', release: {version: 'v1.2.0', notes: 'Fixture release notes.'}},
    updateStatus: 'Download this release from GitHub.',
    onCheck: () => { checks++ }
  })
  await ui.expect('first:', 'second:', 'Edit remote · first', 'first-1', '[U] Updates')
  await ui.key(down)
  await ui.expect('first:', 'Edit remote · second', 'second-2', 'Enter Open')
  await ui.key(enter)
  await ui.expect('second:', 'Ctrl+S Continue')
  await ui.key(enter)
  await ui.expect('Remote (required)', 'Enter Apply')
  await ui.key('\x15')
  await ui.key('unsaved-path')
  await ui.key(enter)
  await ui.expect('unsaved-path', 'Ctrl+S Continue')
  await ui.key('\x1b')
  await ui.expect('second-2', 'Enter Open')
  assert.equal((await readConfig()).second.remote, second)
  await ui.key('t')
  await ui.expect('Connected to second.')
  await ui.key('u')
  await ui.expect('second:', 'Available  v1.2.0', 'Fixture release notes.', 'R Check now')
  await ui.key('r')
  await setTimeout(50)
  assert.equal(checks, 1)
  await ui.key('\x1b')
  await ui.expect('Enter Open', '[A] Add remote')
  await ui.key('a')
  await ui.expect('first:', 'second:', 'Remote name', '[U] Updates')
  await ui.key('\x1b')
  await ui.expect('Enter Open')
  await ui.key('\x1b[A')
  await ui.expect('Edit remote · second', 'D Remove')
  await ui.key('d')
  await ui.expect('Remove remote · second', 'Enter Remove')
  await ui.key('second')
  assert.equal((await readConfig()).second.remote, second)
  await ui.key(enter)
  await ui.expect('Removed second from rclone config.', 'Edit remote · first')
  assert.equal((await readConfig()).second, undefined)
})

test('OneDrive setup discovers drives and saves the second drive selected with Down', {
  skip: !oneDrive?.options.some(option => option.Name === 'tenant_url') &&
    'Requires an rclone version with the OneDrive tenant URL option'
}, async t => {
  process.env.RCLONE_CONFIG = path.join(root, 'onedrive.conf')
  const first = {id: 'first-drive', name: 'Personal Documents', driveType: 'business'}
  const second = {id: testDriveID, name: 'Team Documents', driveType: 'documentLibrary'}
  const requests = []
  const server = createServer((req, res) => {
    requests.push(req.url)
    res.setHeader('Content-Type', 'application/json')
    if (req.url.endsWith('/me/drives')) return res.end(JSON.stringify({value: [first, second]}))
    if (req.url.endsWith('/me/drive')) return res.end(JSON.stringify(first))
    if (req.url.endsWith('/drives/' + testDriveID + '/root')) {
      return res.end(JSON.stringify({name: 'Team Documents', webUrl: 'https://example.invalid/documents',
        parentReference: {driveType: 'documentLibrary'}}))
    }
    res.statusCode = 404
    res.end('{}')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => server.close(resolve)))
  const token = JSON.stringify({access_token: 'fixture-token', token_type: 'Bearer', expiry: '2099-01-01T00:00:00Z'})
  await fs.writeFile(process.env.RCLONE_CONFIG, [
    '[drive]', 'type = onedrive', 'token = ' + token,
    'tenant_url = http://127.0.0.1:' + server.address().port, ''
  ].join('\n'))

  const edit = settings(t, ['drive'])
  await edit.expect('drive:', 'Client ID', 'Client secret', 'Show advanced options')
  await edit.key(enter)
  await edit.expect('Ctrl+S Continue')
  await edit.key('a')
  await edit.expect('Hide advanced options', 'Token', '••••••••')
  assert(!edit.frame().includes('fixture-token'))
  await edit.key(continueForm)
  await edit.expect('Refresh the stored authorization?', '↑↓ Choose')
  await edit.key(down)
  await edit.key(enter)
  await edit.expect('Config type', 'OneDrive Personal or Business')
  await edit.key(enter)
  await edit.expect('[U] Updates', 'Drive ID (required)', 'Personal Documents', 'Team Documents', '↑↓ Choose')
  assert(!edit.frame().includes('second-drive-suffix'))
  await edit.key(down)
  await edit.expect('second-drive-suffix')
  await edit.key(enter)
  await edit.expect('Drive OK?')
  await edit.key(enter)
  await edit.expect('Save remote drive?')
  assert.equal((await readConfig()).drive.drive_id, undefined)
  await edit.key(enter)
  await edit.expect('Saved remote drive.', 'Edit remote · drive')
  assert.equal((await readConfig()).drive.drive_id, testDriveID)
  assert(requests.some(request => request.endsWith('/drives/' + testDriveID + '/root')))
})
