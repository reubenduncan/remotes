import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {after, test} from 'node:test'

const supported = process.platform === 'linux' && spawnSync('flock', ['--version']).status === 0 &&
  spawnSync('rclone', ['version']).status === 0
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'remotes-config-test-'))
process.env.XDG_STATE_HOME = path.join(root, 'state')
after(() => fs.rm(root, {recursive: true}))
const {command} = await import('../src/rclone.mjs')
const {applyRemoteForm, configureRemote, discardRemote, listProviders, optionDefault, prepareRemote,
  providerOptions, saveRemote} =
  await import('../src/remote-config.mjs')

async function draftFor(t, name, type) {
  const draft = await prepareRemote(name, type)
  t.after(() => discardRemote(draft))
  return draft
}

async function answerAliasPath(draft, question, destination) {
  let result = await configureRemote(draft, question, destination)
  if (result.Option?.Name === 'config_fs_advanced') {
    result = await configureRemote(draft, result, 'false')
  }
  assert.equal(result.State, '')
}

async function configuredAlias(draft, destination) {
  const question = await configureRemote(draft)
  assert.equal(question.Option.Name, 'remote')
  await answerAliasPath(draft, question, destination)
}

async function readConfig(config = process.env.RCLONE_CONFIG) {
  const {stdout} = await command(['--config', config, 'config', 'dump'])
  return JSON.parse(stdout)
}

test('a draft leaves the live configuration untouched until save, including when editing', {skip: !supported}, async t => {
  const config = path.join(root, 'alias.conf')
  process.env.RCLONE_CONFIG = config
  const cancelled = await draftFor(t, 'backup', 'alias')
  await configuredAlias(cancelled, root)
  await assert.rejects(fs.stat(config), {code: 'ENOENT'})
  await discardRemote(cancelled)

  const create = await draftFor(t, 'backup', 'alias')
  await configuredAlias(create, root)
  await saveRemote(create)
  assert.equal((await readConfig()).backup.remote, root)
  await assert.rejects(prepareRemote('backup', 'alias'), /already exists/)

  const edit = await draftFor(t, 'backup')
  const question = await configureRemote(edit)
  assert.equal(optionDefault(question.Option), root)
  const changed = path.join(root, 'edited')
  await answerAliasPath(edit, question, changed)
  assert.equal((await readConfig()).backup.remote, root)
  await saveRemote(edit)
  assert.equal((await readConfig()).backup.remote, changed)
})

test('a concurrent config change is preserved when a stale draft tries to save', {skip: !supported}, async t => {
  process.env.RCLONE_CONFIG = path.join(root, 'concurrent.conf')
  const initial = await draftFor(t, 'backup', 'alias')
  await configuredAlias(initial, root)
  await saveRemote(initial)

  const stale = await draftFor(t, 'second', 'alias')
  await configuredAlias(stale, root)
  await command(['config', 'create', 'elsewhere', 'alias', 'remote=' + root])
  await assert.rejects(saveRemote(stale), /configuration changed/)
  assert.deepEqual(Object.keys(await readConfig()).sort(), ['backup', 'elsewhere'])
})

test('a new SFTP password is obscured, and keeping it on edit preserves the stored value', {skip: !supported}, async t => {
  process.env.RCLONE_CONFIG = path.join(root, 'sftp.conf')
  const create = await draftFor(t, 'backup-sftp', 'sftp')
  async function passwordQuestion(draft) {
    let question = await configureRemote(draft)
    for (let index = 0; index < 12 && question.Option?.Name !== 'pass'; index++) {
      question = await configureRemote(draft, question,
        question.Option.Name === 'host' ? 'sftp.example.invalid' : optionDefault(question.Option))
    }
    assert.equal(question.Option?.Name, 'pass')
    return question
  }
  const password = 'a temporary fixture passphrase'
  await configureRemote(create, await passwordQuestion(create), password)
  const {pass: stored} = (await readConfig(create.config))['backup-sftp']
  assert.ok(stored && stored !== password)

  await fs.copyFile(create.config, process.env.RCLONE_CONFIG)
  const edit = await draftFor(t, 'backup-sftp')
  const question = await passwordQuestion(edit)
  assert.equal(optionDefault(question.Option), stored)
  await configureRemote(edit, question, stored, {keep: true})
  assert.equal((await readConfig(edit.config))['backup-sftp'].pass, stored)
})

test('the SFTP form applies basic and advanced changes while retaining unchanged credentials', {skip: !supported}, async t => {
  process.env.RCLONE_CONFIG = path.join(root, 'sftp-form.conf')
  const provider = (await listProviders()).find(item => item.id === 'sftp')
  const fields = providerOptions(provider, '')
  async function apply(draft, changes) {
    const result = await applyRemoteForm(draft, {
      fields: new Set(fields.map(field => field.Name)),
      values: new Map(Object.entries(changes)),
      advanced: fields.some(field => field.Advanced && Object.hasOwn(changes, field.Name))
    })
    assert.equal(result.State, '', result.Error)
    assert.equal(result.Error, '')
    await saveRemote(draft)
  }

  const create = await draftFor(t, 'backup-sftp', 'sftp')
  const password = 'the form fixture password'
  await apply(create, {host: 'sftp.example.invalid', pass: password, set_modtime: 'false'})
  const {pass: stored, set_modtime: modtime} = (await readConfig())['backup-sftp']
  assert.ok(stored && stored !== password)
  assert.equal(modtime, 'false')

  const edit = await draftFor(t, 'backup-sftp')
  await apply(edit, {port: '2222'})
  const updated = (await readConfig())['backup-sftp']
  assert.equal(updated.port, '2222')
  assert.equal(updated.pass, stored)
  assert.equal(updated.set_modtime, modtime)
})
