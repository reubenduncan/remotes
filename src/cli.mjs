#!/usr/bin/env node
import {execFile} from 'node:child_process'
import {homedir} from 'node:os'
import {promisify} from 'node:util'
import {bundledExecutable} from './platform.mjs'
import {endpoint, errorMessage, local, remotes} from './rclone.mjs'
import {terminalTheme} from './terminal-theme.mjs'
import {work} from './transfers.mjs'

const usage = 'Usage: remotes [left-directory] [right-directory]'

async function main(args) {
  if (args[0] === '--worker') return work(args[1])
  if (args[0] === '--locked-worker') return work(args[1], true)
  if (args[0] === '--self-test') {
    const rclone = bundledExecutable('rclone')
    const lock = bundledExecutable('remotes-lock')
    if (!rclone || !lock) throw new Error('The release is missing its bundled tools.')
    const execute = promisify(execFile)
    const options = {timeout: 10000, windowsHide: true}
    await Promise.all([
      import('./app.mjs'), import('ink'),
      execute(rclone, ['version'], options),
      execute(lock, ['identity', String(process.pid)], options)
    ])
    return
  }
  if (args.includes('--help') || args.includes('-h')) {
    console.log(usage + '\nLocations can be local paths or remote:path.')
    return
  }
  if (args.length > 2) throw new Error(usage)
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('Open remotes in a terminal.')

  const {createElement} = await import('react')
  const {render} = await import('ink')
  const {App} = await import('./app.mjs')
  const left = local(process.cwd())
  const right = local(homedir())
  const names = await remotes()
  const places = [
    args[0] ? endpoint(args[0], names) : left,
    args[1] ? endpoint(args[1], names) : names.length ? {remote: names[0], dir: ''} : right
  ]
  const theme = await terminalTheme(process.stdin, process.stdout)
  await render(createElement(App, {initialNames: names, initialPlaces: places, theme})).waitUntilExit()
}

try {
  await main(process.argv.slice(2))
} catch (error) {
  console.error(errorMessage(error))
  process.exitCode = 1
}
