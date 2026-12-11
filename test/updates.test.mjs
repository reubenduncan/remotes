import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import {tmpdir} from 'node:os'
import path from 'node:path'
import {test} from 'node:test'
import {availableUpdate, fetchLatestRelease} from '../src/updates.mjs'

const release = {
  tag_name: 'v1.10.0',
  assets: [
    {name: 'remotes-v1.10.0-windows-arm64.zip', size: 42000, state: 'uploaded'},
    {name: 'SHA256SUMS', state: 'uploaded'},
    {name: 'SHA256SUMS.sig', state: 'uploaded'}
  ],
  body: 'Release notes'
}

test('update discovery compares stable tags and selects the matching signed package', () => {
  const options = {version: 'v1.9.0', platform: 'win32', arch: 'arm64'}
  assert.deepEqual(availableUpdate(release, options), {
    version: 'v1.10.0',
    size: 42000,
    installable: true,
    notes: 'Release notes',
    url: 'https://github.com/reubenduncan/remotes/releases/tag/v1.10.0'
  })
  assert.equal(availableUpdate(release, {...options, arch: 'x64'}).installable, false)
  assert.equal(availableUpdate({...release, assets: release.assets.slice(0, -1)}, options).installable, false)
  assert.equal(availableUpdate({...release, prerelease: true}, options), null)
  assert.equal(availableUpdate({...release, draft: true}, options), null)
  assert.equal(availableUpdate({...release, tag_name: 'v1.10.0-beta'}, options), null)
  assert.equal(availableUpdate(release, {...options, version: 'v2.0.0'}), null)
})

test('startup reuses the daily release cache and a manual check sends its ETag', async t => {
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'remotes-update-test-'))
  t.after(() => fs.rm(dir, {recursive: true}))
  const file = path.join(dir, 'update.json')
  const checks = []
  const request = async (url, {headers}) => {
    checks.push(headers)
    assert.equal(url, 'https://api.github.com/repos/reubenduncan/remotes/releases/latest')
    if (checks.length === 1) return Response.json(release, {headers: {etag: '"release-1"'}})
    return new Response(null, {status: 304})
  }
  assert.deepEqual(await fetchLatestRelease({file, request}), release)
  assert.deepEqual(await fetchLatestRelease({file, request}), release)
  assert.equal(checks.length, 1)
  assert.deepEqual(await fetchLatestRelease({file, request, force: true}), release)
  assert.equal(checks.length, 2)
  assert.equal(checks[1]['If-None-Match'], '"release-1"')
})
