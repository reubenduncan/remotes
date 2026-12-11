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
import {createElement as h} from 'react'
import {render} from 'ink'

const root = await fs.mkdtemp(path.join(tmpdir(), 'remotes-form-test-'))
process.env.XDG_STATE_HOME = path.join(root, 'state')
after(() => fs.rm(root, {recursive: true, force: true}))
const {command, rclone} = await import('../src/rclone.mjs')
const {listProviders, providerOptions} = await import('../src/remote-config.mjs')
const {chooseOption, optionChoices, startOptionEdit} = await import('../src/remote-fields.mjs')
const {RemoteWizard} = await import('../src/remote-wizard.mjs')
const supported = process.platform === 'linux' && spawnSync('flock', ['--version']).status === 0 &&
  spawnSync(rclone, ['version']).status === 0
const providers = supported ? await listProviders() : []
const oneDrive = providers.find(provider => provider.id === 'onedrive')
const testDriveID = 'b!' + 'team-drive-'.repeat(12) + 'second-drive-suffix'
const down = '\x1b[B'
const enter = '\r'
const continueForm = '\x13'

function wizard(t, {remote, names = []} = {}) {
  const stdin = new PassThrough()
  stdin.isTTY = true
  stdin.ref = stdin.unref = stdin.setRawMode = () => {}
  const stdout = new PassThrough()
  stdout.columns = 90
  let frame = ''
  let controls = []
  let saved
  stdout.on('data', chunk => { frame = stripVTControlCharacters(String(chunk)) })
  const ui = render(h(RemoteWizard, {
    remote, names, width: 90, height: 22, active: true, accent: 'cyan',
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

  const edit = wizard(t, {remote: 'drive'})
  await edit.expect('Client ID', 'Client secret', 'Show advanced options', 'Ctrl+S Continue')
  await edit.key('a')
  await edit.expect('Hide advanced options', 'Token', '••••••••')
  assert(!edit.frame().includes('fixture-token'))
  await edit.key(continueForm)
  await edit.expect('Refresh the stored authorization?', '↑↓ Choose')
  await edit.key(down)
  await edit.key(enter)
  await edit.expect('Config type', 'OneDrive Personal or Business')
  await edit.key(enter)
  await edit.expect('Drive ID (required)', 'Personal Documents', 'Team Documents', '↑↓ Choose')
  assert(!edit.frame().includes('second-drive-suffix'))
  await edit.key(down)
  await edit.expect('second-drive-suffix')
  await edit.key(enter)
  await edit.expect('Drive OK?')
  await edit.key(enter)
  await edit.expect('Save remote drive?')
  assert.equal((await readConfig()).drive.drive_id, undefined)
  await edit.key(enter)
  await edit.saved('drive')
  assert.equal((await readConfig()).drive.drive_id, testDriveID)
  assert(requests.some(request => request.endsWith('/drives/' + testDriveID + '/root')))
})
