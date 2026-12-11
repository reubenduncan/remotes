import {existsSync} from 'node:fs'
import path from 'node:path'

export function bundledExecutable(name) {
  const suffix = process.platform === 'win32' ? '.exe' : ''
  const executable = path.join(path.dirname(process.execPath), name + suffix)
  return existsSync(executable) ? executable : undefined
}
