import assert from 'node:assert/strict'
import test from 'node:test'
import stringWidth from 'string-width'
import {breadcrumb} from '../src/breadcrumb.mjs'

test('breadcrumbs collapse intermediate folders and preserve both endpoints', () => {
  const place = {remote: 'backup', dir: 'first/the long middle chain/final'}
  assert.equal(breadcrumb(place, 50), 'backup: › first › the long middle chain › final')
  assert.equal(breadcrumb(place, 26), 'backup: › first … final')
  assert.equal(breadcrumb(place, 19), 'backup: › … › final')
})

test('overlong Unicode endpoints fit the pane and retain their outer context', () => {
  const text = breadcrumb({remote: 'long-remote-name', dir: 'middle/長いフォルダ名'}, 13)
  assert(stringWidth(text) <= 13)
  assert(text.startsWith('long'))
  assert(text.endsWith('名'))
})
