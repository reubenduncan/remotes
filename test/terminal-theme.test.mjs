import assert from 'node:assert/strict'
import {PassThrough} from 'node:stream'
import {test} from 'node:test'
import {terminalTheme} from '../src/terminal-theme.mjs'

test('the palette query handles a split reply and preserves typed input', async () => {
  const input = new PassThrough()
  input.isTTY = true
  input.isRaw = false
  input.setRawMode = raw => { input.isRaw = raw }
  const output = {
    isTTY: true,
    write(query) {
      assert.equal(query, '\x1b]11;?\x1b\\')
      assert.equal(input.isRaw, true)
      input.write('g\x1b]11;rgb:f4f4/f2f2')
      input.write('/ecec\x1b\\go')
    }
  }
  const theme = await terminalTheme(input, output, {TERM: 'xterm-256color'})
  assert.equal(theme.sidebar, '#eeeeee')
  assert.equal(theme.backdrop, 'rgb(220,218,212)')
  assert.equal(input.isRaw, false)
  assert.equal(input.read().toString(), 'ggo')
})

test('palette hints and explicit themes work without a terminal probe', async () => {
  const input = {isTTY: true}
  const output = {isTTY: true}
  const light = await terminalTheme(input, output, {TERM: 'dumb', COLORFGBG: '0;15'})
  const dark = await terminalTheme(input, output, {TERM: 'xterm', COLORFGBG: '0;15', REMOTES_THEME: 'dark'})
  assert.equal(light.sidebar, '#eeeeee')
  assert.equal(dark.sidebar, '#1c1c1c')
  assert.equal(light.backdrop, undefined)
})
