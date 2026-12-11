import {createElement as h, useEffect, useRef, useState} from 'react'
import {Box, Text, useInput} from 'ink'
import {command, errorMessage} from './rclone.mjs'
import {listProviders} from './remote-config.mjs'
import {helpLines, visibleItems} from './remote-fields.mjs'
import {RemoteWizard} from './remote-wizard.mjs'
import {editText, startEdit, TextInput} from './text-input.mjs'
import {withTransferLock} from './transfers.mjs'
import {installedVersion, managedInstall} from './updates.mjs'

const add = Symbol('add remote')
const updates = Symbol('updates')
const clean = value => String(value).replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
const line = (value, props = {}) => h(Text, {wrap: 'truncate-end', ...props}, clean(value))
const clamp = (index, count) => Math.max(0, Math.min(count - 1, index))

export function Settings({
  names, width, height, active, accent, muted, update, updateStatus, updateSize,
  onCheck, onInstall, onControls, onReload, onClose, onQuit, onTransfers
}) {
  const [selection, setSelection] = useState(names[0] ?? add)
  const [mainFocus, setMainFocus] = useState(false)
  const [revision, setRevision] = useState(0)
  const [formKeys, setFormKeys] = useState([])
  const [removal, setRemoval] = useState(null)
  const [notice, setNotice] = useState('')
  const [error, setError] = useState(false)
  const [busy, setBusy] = useState(false)
  const [noteOffset, setNoteOffset] = useState(0)
  const pending = useRef(false)
  const [registry] = useState(() => ({controller: new AbortController(), request: null}))
  const items = [...names, add, updates]
  const item = items.includes(selection) ? selection : names[0] ?? add
  const remote = typeof item === 'string' ? item : null
  const updatesSelected = item === updates
  const sidebarWidth = Math.min(28, Math.max(15, Math.floor(width / 4)))
  const contentWidth = width - sidebarWidth - 1
  const contentHeight = height - Number(Boolean(notice))
  const release = update.release
  const notes = updatesSelected && release ? helpLines(release.notes.slice(0, 16000), contentWidth) : []
  const url = updatesSelected && release ? helpLines(release.url, contentWidth) : []
  const notesRows = Math.max(0, contentHeight - 5 - url.length)
  const lastNote = Math.max(0, notes.length - notesRows)
  const notesStart = Math.min(noteOffset, lastNote)
  const canCheck = !['checking', 'installing', 'ready'].includes(update.phase)
  const canInstall = managedInstall && update.phase === 'available' && release?.installable

  useEffect(() => () => registry.controller.abort(), [registry])

  useEffect(() => {
    let keys
    if (removal) keys = ['Enter Remove', 'Esc Cancel', 'Ctrl+U Clear']
    else if (busy) keys = []
    else if (mainFocus && !updatesSelected) keys = formKeys
    else if (mainFocus) {
      keys = []
      if (lastNote) keys.push('↑↓ Notes')
      if (canInstall) keys.push('Enter Install')
      if (canCheck) keys.push('R Check now')
      keys.push('Esc Sidebar')
    } else {
      const compact = width < 72
      keys = [compact ? '↑↓' : '↑↓ Select', compact ? '↵ Open' : 'Enter Open', 'A Add']
      if (remote) keys.push('T Test', compact ? 'D Del' : 'D Remove')
      if (!updatesSelected) keys.push('R Reload')
      else if (canCheck) keys.push('R Check now')
      keys.push(compact ? 'Esc' : 'Esc Close')
      if (width >= 80) keys.push('Q Quit')
    }
    onControls(keys)
  }, [removal, busy, mainFocus, updatesSelected, formKeys, lastNote, canInstall, canCheck, width, remote, onControls])

  function loadProviders() {
    registry.request ??= listProviders(registry.controller.signal).catch(error => {
      registry.request = null
      throw error
    })
    return registry.request
  }

  function select(next, focus = false) {
    setSelection(next)
    setMainFocus(focus)
    setNotice('')
    setNoteOffset(0)
  }

  function run(label, task) {
    if (pending.current) return
    pending.current = true
    setBusy(true)
    setError(false)
    setNotice(label)
    Promise.resolve().then(task).then(setNotice).catch(error => {
      setError(true)
      setNotice(errorMessage(error))
    }).finally(() => {
      pending.current = false
      setBusy(false)
    })
  }

  function reload() {
    run('Reloading remotes…', async () => {
      await onReload()
      setRevision(old => old + 1)
      return 'Remotes reloaded.'
    })
  }

  function removeRemote() {
    const {name, editor} = removal
    setRemoval(null)
    if (editor.text.join('') !== name) {
      setError(false)
      setNotice('Remote removal cancelled.')
      return
    }
    run('Removing ' + name + '…', async () => {
      await withTransferLock(() => command(['config', 'delete', '--', name]))
      const refreshed = await onReload()
      setSelection(refreshed[clamp(names.indexOf(name), refreshed.length)] ?? add)
      return 'Removed ' + name + ' from rclone config.'
    })
  }

  function saved(name) {
    setMainFocus(false)
    setRevision(old => old + 1)
    run('Refreshing remotes…', async () => {
      await onReload()
      setSelection(name)
      return 'Saved remote ' + name + '.'
    })
  }

  useInput((input, key) => {
    if (pending.current) return
    if (removal) {
      if (key.escape) setRemoval(null)
      else if (key.return) removeRemote()
      else setRemoval(old => ({...old, editor: editText(old.editor, input, key)}))
      return
    }
    const letter = input.toLowerCase()
    const delta = Number(key.downArrow) - Number(key.upArrow)
    if (mainFocus) {
      if (key.escape || key.leftArrow || key.tab) setMainFocus(false)
      else if (delta || key.pageDown || key.pageUp) {
        const step = delta || (key.pageDown ? 1 : -1) * notesRows
        setNoteOffset(old => clamp(old + step, lastNote + 1))
      } else if (letter === 'r' && canCheck) onCheck()
      else if (key.return && canInstall) onInstall(release)
      else if (letter === 'q') onQuit()
      return
    }

    if (key.escape) onClose()
    else if (letter === 'q') onQuit()
    else if (letter === 'j') onTransfers()
    else if (letter === 'a') select(add, true)
    else if (letter === 'u') select(updates, true)
    else if (delta || key.pageDown || key.pageUp) {
      const step = delta || (key.pageDown ? 1 : -1) * Math.max(1, height - 3)
      setSelection(old => items[clamp(Math.max(0, items.indexOf(old)) + step, items.length)])
      setNoteOffset(0)
      setNotice('')
    } else if (key.return || key.tab || key.rightArrow || letter === 'e' && remote) {
      setMainFocus(true)
    } else if (letter === 'r') {
      if (!updatesSelected) reload()
      else if (canCheck) onCheck()
    } else if (letter === 't' && remote) {
      run('Testing ' + remote + '…', async () => {
        await command(['lsf', '--max-depth=1', '--', remote + ':'])
        return 'Connected to ' + remote + '.'
      })
    } else if (letter === 'd' && remote) {
      setNotice('')
      setRemoval({name: remote, editor: startEdit('')})
    }
  }, {isActive: active && (Boolean(removal) || !mainFocus || updatesSelected)})

  let panel
  if (removal) {
    panel = [
      line('Remove remote · ' + removal.name, {bold: true, color: accent}),
      ...helpLines('Type the remote name to remove its configuration.', contentWidth)
        .map((row, index) => line(row, {key: index})),
      h(TextInput, {editor: removal.editor, width: contentWidth})
    ]
  } else if (updatesSelected) {
    panel = [
      line('Updates', {bold: true, color: accent}),
      line('Installed  ' + installedVersion),
      release && line('Available  ' + release.version + (updateSize ? '  ·  ' + updateSize : '')),
      line(updateStatus || ' ', {color: update.error ? 'red' : accent}),
      notes.length > 0 && line('Release notes', {bold: true}),
      ...notes.slice(notesStart, notesStart + notesRows).map((row, index) => line(row, {key: index})),
      ...url.map((row, index) => line(row, {key: 'url-' + index, dimColor: true}))
    ]
  } else {
    panel = [h(RemoteWizard, {
      key: (remote === null ? 'add' : 'remote:' + remote) + ':' + revision,
      remote, names, width: contentWidth, height: contentHeight, active: active && mainFocus && !busy,
      accent, loadProviders, onControls: setFormKeys, onSaved: saved,
      onClose: () => {
        setMainFocus(false)
        setNotice('')
        setRevision(old => old + 1)
      }
    })]
  }

  function sidebarRow(label, key, current) {
    return line(label, {key, inverse: current && !mainFocus, bold: current, color: current ? accent : undefined})
  }

  return h(Box, {width, height},
    h(Box, {
      width: sidebarWidth, height, flexDirection: 'column', flexShrink: 0, paddingRight: 1,
      borderStyle: 'single', borderColor: muted, borderTop: false, borderBottom: false, borderLeft: false
    },
    line('Remotes', {bold: true}),
    ...visibleItems(names, remote === null ? names.length - 1 : names.indexOf(remote), height - 3, (name, current) =>
      sidebarRow(name + ':', 'remote:' + name, remote !== null && current)),
    h(Box, {flexGrow: 1}),
    sidebarRow('[A] Add remote', 'add', item === add),
    sidebarRow('[U] Updates', 'updates', updatesSelected)),
    h(Box, {width: contentWidth + 1, height, paddingLeft: 1, flexDirection: 'column', overflow: 'hidden'},
      ...panel,
      notice && h(Box, {flexGrow: 1}),
      notice && line(notice, {color: error ? 'yellow' : undefined})))
}
