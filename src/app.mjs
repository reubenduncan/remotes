import {homedir} from 'node:os'
import path from 'node:path'
import {createElement as h, useEffect, useRef, useState} from 'react'
import {Box, Text, useApp, useInput, useStdout} from 'ink'
import stringWidth from 'string-width'
import wrapAnsi from 'wrap-ansi'
import {breadcrumb} from './breadcrumb.mjs'
import {editText, startEdit, TextInput} from './text-input.mjs'
import {
  child, command, endpoint, entries, errorMessage, local, location, parent, remotes, storage
} from './rclone.mjs'
import {RemoteWizard} from './remote-wizard.mjs'
import {
  canCancel, inProgress, jobs, launch, recentLog, requestCancellation, stateDir, withTransferLock
} from './transfers.mjs'
import {availableUpdate, fetchLatestRelease, installedVersion, installUpdate, managedInstall} from './updates.mjs'

const home = local(homedir())
const filesystem = local(path.parse(homedir()).root)
const clean = value => String(value).replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
const line = (value, props = {}) => h(Text, {wrap: 'truncate-end', ...props}, clean(value))
const move = (index, delta, length) => Math.max(0, Math.min(length - 1, index + delta))
const sidebarActions = ['jobs', 'settings']

function size(value, compact = false, decimals = 1) {
  if (!Number.isFinite(value) || value < 0) return '—'
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB']
  const index = value > 0 ? Math.min(units.length - 1, Math.floor(Math.log(value) / Math.log(1024))) : 0
  const amount = value / 1024 ** index
  return amount.toFixed(index ? decimals : 0) + (compact ? units[index][0] : ' ' + units[index])
}

function paneStorage(usage, width) {
  if (usage === undefined) return 'Checking space…'
  if (!usage) return 'Space unavailable'
  const full = size(usage.free) + ' free / ' + size(usage.total)
  if (stringWidth(full) <= width) return full
  const compact = size(usage.free, true) + '/' + size(usage.total, true)
  if (stringWidth(compact + ' free') <= width) return compact + ' free'
  if (stringWidth(compact) <= width) return compact
  return size(usage.free, true, 0) + '/' + size(usage.total, true, 0)
}

function progressBar(width, filled, offset = 0) {
  return '░'.repeat(offset) + '█'.repeat(filled) + '░'.repeat(width - offset - filled)
}

function StorageMeter({usage, width, accent, dimmed}) {
  if (!Number.isFinite(usage?.total) || usage.total <= 0) return line(' ')
  const hasFree = Number.isFinite(usage.free) && usage.free >= 0
  if (!hasFree && (!Number.isFinite(usage.used) || usage.used < 0)) return line(' ')
  const used = hasFree ? usage.total - usage.free : usage.used
  const fraction = Math.max(0, Math.min(1, used / usage.total))
  const label = Math.round(fraction * 100) + '% used'
  const barWidth = Math.min(16, width - stringWidth(label) - 1)
  if (barWidth <= 0) return line(label, {dimColor: dimmed})
  return h(Text, {wrap: 'truncate-end', dimColor: dimmed},
    h(Text, {color: accent}, progressBar(barWidth, Math.round(barWidth * fraction))),
    ' ' + label)
}

function visible(items, selected, count) {
  const start = Math.min(Math.max(0, selected - count + 1), Math.max(0, items.length - count))
  return items.slice(start, start + count).map((item, index) => [item, start + index])
}

function withParent(place, rows = []) {
  return parent(place).dir === place.dir ? rows : [{Name: '..', IsDir: true}, ...rows]
}

function useFolder(place, revision) {
  const [listing, setListing] = useState({})
  const [quota, setQuota] = useState({})
  const address = location(place)
  useEffect(() => {
    const controller = new AbortController()
    const {signal} = controller
    entries(place, signal).then(
      rows => { if (!signal.aborted) setListing({address, revision, rows}) },
      error => { if (!signal.aborted) setListing({address, revision, error: errorMessage(error)}) }
    )
    storage(place, signal).then(
      usage => { if (!signal.aborted) setQuota({address, revision, usage}) },
      () => { if (!signal.aborted) setQuota({address, revision, usage: null}) }
    )
    return () => controller.abort()
  }, [address, revision])
  return {
    ...(listing.address === address && listing.revision === revision ? listing : {}),
    usage: quota.address === address && quota.revision === revision ? quota.usage : undefined
  }
}

function Pane({focused, dimmed, accent, place, result, listing, cursor, height, width, editor}) {
  const contentWidth = width - 3
  const status = result.error || (!result.rows && 'Loading…')
  const count = result.rows ? result.rows.length : null
  const items = count === null ? '' : count + (count === 1 ? ' item' : ' items')
  const quota = paneStorage(result.usage, contentWidth - (items ? stringWidth(items) + 1 : 0))
  return h(Box, {
    flexDirection: 'column', flexShrink: 0, width, height, paddingX: 1,
    borderStyle: 'single', borderTop: false, borderBottom: false, borderRight: false,
    borderColor: 'gray', borderDimColor: dimmed
  },
  editor ? h(TextInput, {editor, width: contentWidth}) : line(breadcrumb(place, contentWidth), {
    bold: focused, color: focused ? accent : undefined, inverse: focused && cursor === -1, dimColor: dimmed
  }),
  status ? line(status, {color: result.error ? 'red' : undefined, dimColor: dimmed || !result.error}) : null,
  ...visible(listing, cursor, height - 3 - Number(Boolean(status))).map(([entry, index]) =>
    h(Box, {key: index, width: '100%', justifyContent: 'space-between'},
      h(Box, {flexShrink: 1, minWidth: 0},
        line((entry.IsDir ? '▸ ' : '  ') + entry.Name, {
          inverse: focused && !editor && index === cursor, color: entry.IsDir ? accent : undefined, dimColor: dimmed
        })),
      entry.IsDir ? null : h(Box, {flexShrink: 0, marginLeft: 1},
        line(size(entry.Size), {inverse: focused && !editor && index === cursor, dimColor: dimmed || index !== cursor}))
    )),
  h(Box, {flexGrow: 1}),
  h(Box, {width: '100%', justifyContent: 'space-between'},
    h(Box, {flexShrink: 1, minWidth: 0}, line(quota, {dimColor: true})),
    items ? h(Box, {flexShrink: 0, marginLeft: 1}, line(items, {dimColor: true})) : null),
  h(StorageMeter, {usage: result.usage, width: contentWidth, accent, dimmed}))
}

function logRecord(entry) {
  try {
    return JSON.parse(entry)
  } catch {
    return null
  }
}

function formatLog(entry) {
  const {msg, stats} = logRecord(entry) || {}
  if (stats) {
    const total = stats.totalBytes ? ' / ' + size(stats.totalBytes) : ''
    return size(stats.bytes) + total + '  ' + size(stats.speed) + '/s  ·  ' +
      stats.transfers + ' copied  ·  ' + stats.errors + ' errors'
  }
  return msg || entry
}

function transferPercent(lines) {
  for (let index = lines.length - 1; index >= 0; index--) {
    const stats = logRecord(lines[index])?.stats
    if (stats?.totalBytes > 0 && Number.isFinite(stats.bytes)) {
      return Math.min(100, Math.max(0, Math.floor(stats.bytes / stats.totalBytes * 100)))
    }
  }
  return null
}

function Progress({operations, running, cancelling, percent, dimmed}) {
  const width = 8
  const filled = percent === null ? 0 : Math.floor(percent * width / 100)
  const offset = Math.floor(Date.now() / 1000) % (width - 1)
  const bar = running && percent === null ? progressBar(width, 2, offset) : progressBar(width, filled)
  const label = running ? percent === null ? '…' : percent + '%' :
    cancelling ? 'Cancelling' : operations ? 'Queued' : 'Idle'
  return line(bar + ' ' + label, {dimColor: dimmed})
}

function keyLegend(keys, width) {
  const spaced = keys.join('  ')
  return stringWidth(spaced) <= width ? spaced : keys.join(' ')
}

function updateMessage(update) {
  if (update.error) return update.error
  if (update.phase === 'checking') return 'Checking GitHub…'
  if (update.phase === 'ready') return 'Update installed. Reopen Remotes to use it.'
  if (update.phase === 'current') return 'You’re running the latest release.'
  if (update.phase === 'installing') {
    if (update.progress?.phase === 'downloading') {
      const {bytes = 0, total} = update.progress
      const percent = total > 0 ? Math.min(100, Math.floor(bytes / total * 100)) : null
      return percent === null ? 'Downloading · ' + size(bytes) :
        'Downloading ' + progressBar(16, Math.floor(percent * 16 / 100)) + ' ' + percent + '%'
    }
    return update.progress?.phase === 'checking' ? 'Checking the staged installation…' : 'Verifying release…'
  }
  if (!managedInstall) return 'Download this release from GitHub.'
  return update.release?.installable ? '' : 'This release has no signed package for this platform.'
}

function Popup({rows, width, panelHeight, accent, muted, keys, children}) {
  const background = Array(panelHeight).fill(' '.repeat(width)).join('\n')
  return h(Box, {
    position: 'absolute', width: '100%', height: rows,
    alignItems: 'center', justifyContent: 'center'
  },
  h(Box, {width, height: panelHeight, flexDirection: 'column'},
    // Paint blank cells before the card, so the terminal's default background shows through.
    h(Text, {wrap: 'truncate-end'}, background),
    h(Box, {
      position: 'absolute', height: panelHeight, width, paddingX: 1, borderStyle: 'round',
      borderColor: accent, overflow: 'hidden', flexDirection: 'column'
    },
    h(Box, {height: panelHeight - 3, flexShrink: 0, flexDirection: 'column', overflow: 'hidden'}, children),
    line(keyLegend(keys, width - 4) || ' ', {color: muted}))))
}

export function App({initialNames, initialPlaces, theme}) {
  const {exit} = useApp()
  const {stdout} = useStdout()
  const [dimensions, setDimensions] = useState([stdout.columns || 80, stdout.rows || 24])
  const [places, setPlaces] = useState(initialPlaces)
  const [names, setNames] = useState(initialNames)
  const [cursors, setCursors] = useState([0, 0])
  const [lane, setLane] = useState(0)
  const [treeFocus, setTreeFocus] = useState(false)
  const [sidebarCursor, setSidebarCursor] = useState('home')
  const [expanded, setExpanded] = useState({})
  const treeRequests = useRef(new Map())
  const [revision, setRevision] = useState(0)
  const [screen, setScreen] = useState('browse')
  const [wizard, setWizard] = useState(null)
  const [wizardKeys, setWizardKeys] = useState(['Esc Cancel'])
  const [remoteCursor, setRemoteCursor] = useState(0)
  const [jobCursor, setJobCursor] = useState(0)
  const [openedJob, setOpenedJob] = useState(null)
  const [cancelTarget, setCancelTarget] = useState(null)
  const [notice, setNotice] = useState('')
  const [history, setHistory] = useState([])
  const [log, setLog] = useState([])
  const [progress, setProgress] = useState(null)
  const [busy, setBusy] = useState(false)
  const pending = useRef(false)
  const [prompt, setPrompt] = useState(null)
  const [value, setValue] = useState('')
  const [editor, setEditor] = useState(null)
  const [transfer, setTransfer] = useState(null)
  const [reviewOffset, setReviewOffset] = useState(0)
  const [update, setUpdate] = useState({phase: 'checking'})
  const [notesOffset, setNotesOffset] = useState(0)
  const checkingUpdate = useRef(false)

  useEffect(() => { void checkForUpdate() }, [])

  useEffect(() => {
    const resize = () => setDimensions([stdout.columns || 80, stdout.rows || 24])
    stdout.on('resize', resize)
    return () => stdout.off('resize', resize)
  }, [stdout])

  useEffect(() => {
    let stopped = false
    let timer
    async function poll() {
      try {
        const list = await jobs()
        const running = list.find(job => job.phase === 'running')
        const [lines, runningLines] = await Promise.all([
          openedJob ? recentLog(openedJob) : [],
          running && running.id !== openedJob ? recentLog(running.id) : []
        ])
        if (stopped) return
        setHistory(list)
        setLog(lines)
        if (running) {
          const percent = transferPercent(running.id === openedJob ? lines : runningLines)
          setProgress(old => ({
            id: running.id, percent: percent ?? (old?.id === running.id ? old.percent : null)
          }))
        } else {
          setProgress(null)
        }
      } catch (error) {
        if (!stopped) setNotice(errorMessage(error))
      } finally {
        if (!stopped) timer = setTimeout(poll, 1000)
      }
    }
    void poll()
    return () => {
      stopped = true
      clearTimeout(timer)
    }
  }, [openedJob])

  useEffect(() => {
    const requests = treeRequests.current
    return () => {
      for (const controller of requests.values()) controller.abort()
    }
  }, [])

  const operations = history.filter(inProgress).length
  const previousOperations = useRef(operations)
  useEffect(() => {
    if (previousOperations.current && !operations) setRevision(old => old + 1)
    previousOperations.current = operations
  }, [operations])

  const folders = [useFolder(places[0], revision), useFolder(places[1], revision)]
  const [columns, rows] = dimensions
  const tooSmall = columns < 64 || rows < 17
  const height = Math.max(12, rows - 3)
  const sidebarWidth = Math.min(28, Math.floor(columns * 0.30))
  const mainWidth = columns - sidebarWidth
  const leftWidth = Math.floor(mainWidth / 2)
  const dimmed = screen !== 'browse'
  const {accent} = theme
  const popupWidth = Math.max(12, Math.min(wizard ? 104 : 92, columns - 6))
  const review = screen === 'sync'
    ? ['Source       ' + location(transfer.source), 'Destination  ' + location(transfer.destination)]
      .map(row => wrapAnsi(clean(row), popupWidth - 4, {hard: true, trim: false}))
      .join('\n').split('\n')
    : []
  const heightLimit = Math.min(wizard ? 25 : 19, Math.max(8, rows - 4))
  const panelHeight = screen === 'sync' ? Math.min(heightLimit, Math.max(12, review.length + 7)) : heightLimit
  const popupBodyHeight = panelHeight - 3
  const notes = screen === 'updates' && update.release
    ? wrapAnsi(update.release.notes.trim().slice(0, 16000).split('\n').map(clean).join('\n'),
        popupWidth - 4, {hard: true}).split('\n')
    : []
  const notesRows = Math.max(1, popupBodyHeight - 7)
  const lastNotesOffset = Math.max(0, notes.length - notesRows)
  const canInstallUpdate = managedInstall && update.phase === 'available' && update.release?.installable
  const reviewRows = popupBodyHeight - 2 - (prompt ? 2 : 0)
  const lastReviewOffset = Math.max(0, review.length - reviewRows)
  const running = history.find(job => job.phase === 'running')
  const cancelling = history.some(job => job.phase === 'cancelling')
  const selectedJob = openedJob ? history.find(job => job.id === openedJob) : history[jobCursor]
  const canCancelSelected = canCancel(selectedJob)
  const percent = progress && running?.id === progress.id ? progress.percent : null
  const place = places[lane]
  const listings = places.map((folder, index) => withParent(folder, folders[index].rows))
  const listed = listings[lane]
  const paneCursor = Math.min(cursors[lane], listed.length - 1)
  const selected = listed[paneCursor]
  const selectedRemote = names[remoteCursor]
  const tree = []

  function addTree(label, node, id, depth = 0) {
    const branch = expanded[id]
    tree.push({node, label, id, depth, branch})
    for (const folder of branch?.folders || []) {
      addTree(folder.Name, child(node, folder.Name), id + '/' + folder.Name, depth + 1)
    }
  }

  addTree('Home', home, 'home')
  if (home.dir !== filesystem.dir) addTree('Local filesystem', filesystem, 'local')
  for (const remote of names) addTree(remote + ':', {remote, dir: ''}, 'remote:' + remote)
  const sidebarRows = [...tree.map(item => item.id), ...sidebarActions]
  const sidebarIndex = Math.max(0, sidebarRows.indexOf(sidebarCursor))
  const selectedLocation = tree[sidebarIndex]

  function navigate(next) {
    setPlaces(old => old.map((item, index) => index === lane ? next : item))
    setCursors(old => old.map((cursor, index) => index === lane ? 0 : cursor))
    setTreeFocus(false)
  }

  function changeCursor(delta) {
    const last = listed.length - 1
    setCursors(old => old.map((cursor, index) => index === lane
      ? Math.max(-1, Math.min(last, Math.min(cursor, last) + delta))
      : cursor))
  }

  function toggleBranch(open) {
    const item = selectedLocation
    if (!item || open === Boolean(item.branch)) return
    const {id} = item
    const requests = treeRequests.current
    if (item.branch) {
      requests.get(id)?.abort()
      requests.delete(id)
      setExpanded(old => {
        const next = {...old}
        delete next[id]
        return next
      })
      return
    }
    const controller = new AbortController()
    requests.set(id, controller)
    setExpanded(old => ({...old, [id]: {loading: true}}))
    entries(item.node, controller.signal).then(
      children => {
        if (controller.signal.aborted) return
        setExpanded(old => ({...old, [id]: {folders: children.filter(row => row.IsDir)}}))
      },
      error => {
        if (controller.signal.aborted) return
        setNotice(errorMessage(error))
        setExpanded(old => ({...old, [id]: {folders: []}}))
      }
    ).finally(() => {
      if (requests.get(id) === controller) requests.delete(id)
    })
  }

  function refresh() {
    for (const controller of treeRequests.current.values()) controller.abort()
    treeRequests.current.clear()
    setRevision(old => old + 1)
    setExpanded({})
    setSidebarCursor('home')
    setCursors([0, 0])
  }

  function ask(label, submit) {
    setPrompt({label, submit})
    setValue('')
  }

  function action(task) {
    if (pending.current) return
    pending.current = true
    setBusy(true)
    Promise.resolve().then(task).catch(error => setNotice(errorMessage(error)))
      .finally(() => {
        pending.current = false
        setBusy(false)
      })
  }

  async function reloadRemotes(preferred) {
    const updated = await remotes()
    const index = updated.indexOf(preferred)
    setNames(updated)
    setRemoteCursor(old => index < 0 ? move(old, 0, updated.length) : index)
    setPlaces(old => old.map((place, index) =>
      place.remote === null || updated.includes(place.remote) ? place : index === 0 ? local(process.cwd()) : home))
    refresh()
  }

  function openOverlay(next) {
    setOpenedJob(null)
    setScreen(next)
  }

  function editBreadcrumb() {
    setTreeFocus(false)
    setEditor(startEdit(location(place)))
  }

  function reviewTransfer() {
    if (!selected || selected.Name === '..') {
      setNotice('Select a file or folder to copy.')
      return
    }
    setTransfer({
      source: child(place, selected.Name),
      destination: child(places[1 - lane], selected.Name),
      kind: selected.IsDir ? 'directory' : 'file'
    })
    setReviewOffset(0)
    setScreen('sync')
  }

  function sync(overwrite) {
    action(async () => {
      const job = await launch(transfer.source, transfer.destination, overwrite, transfer.kind)
      setHistory(old => [job, ...old.filter(item => item.id !== job.id)])
      setNotice('Transfer queued.')
      setScreen('browse')
    })
  }

  function cancelTransfer(id) {
    setCancelTarget(null)
    action(async () => {
      if (!await requestCancellation(id)) {
        setNotice('This transfer is no longer active.')
        return
      }
      setHistory(old => old.map(job => job.id === id && canCancel(job)
        ? {...job, phase: 'cancelling'} : job))
      setNotice('')
    })
  }

  async function checkForUpdate(force = false) {
    if (checkingUpdate.current) return
    checkingUpdate.current = true
    setUpdate({phase: 'checking'})
    try {
      const release = availableUpdate(await fetchLatestRelease({force}))
      setUpdate({phase: release ? 'available' : 'current', release})
      setNotesOffset(0)
    } catch (error) {
      setUpdate({phase: 'error', error: errorMessage(error)})
    } finally {
      checkingUpdate.current = false
    }
  }

  async function applyUpdate(release) {
    setUpdate({phase: 'installing', release})
    try {
      await installUpdate(release.version, progress => setUpdate({phase: 'installing', release, progress}))
      setUpdate({phase: 'ready', release})
    } catch (error) {
      setUpdate({phase: 'available', release, error: errorMessage(error)})
    }
  }

  useInput((input, key) => {
    if (pending.current) return
    if (tooSmall) {
      if (input.toLowerCase() === 'q') exit()
      return
    }
    if (editor) {
      if (key.escape) setEditor(null)
      else if (key.return) {
        const target = editor.text.join('')
        if (!target) return setNotice('Enter a local path or remote:path.')
        try {
          navigate(endpoint(target, names, place))
          setEditor(null)
        } catch (error) {
          setNotice(errorMessage(error))
        }
      } else {
        setEditor(old => old && editText(old, input, key))
      }
      return
    }
    if (prompt) {
      if (key.escape) setPrompt(null)
      else if (key.return) {
        setPrompt(null)
        try { prompt.submit(value) } catch (error) { setNotice(errorMessage(error)) }
      } else if (key.ctrl && input === 'u') {
        setValue('')
      } else if (key.backspace || key.delete) {
        setValue(old => Array.from(old).slice(0, -1).join(''))
      } else if (input && !key.ctrl && !key.meta && !key.tab && !key.upArrow &&
        !key.downArrow && !key.leftArrow && !key.rightArrow) {
        setValue(old => old + clean(input))
      }
      return
    }
    if (cancelTarget) {
      if (key.escape) setCancelTarget(null)
      if (key.return) cancelTransfer(cancelTarget.id)
      return
    }

    const letter = input.toLowerCase()
    if (letter === 'q') return exit()
    if (key.escape) {
      if (openedJob) setOpenedJob(null)
      else if (screen === 'updates') setScreen('settings')
      else setScreen('browse')
      return
    }
    if (letter === 'm' || letter === 'j') {
      openOverlay(letter === 'm' ? 'settings' : 'jobs')
      return
    }
    const delta = key.upArrow ? -1 : key.downArrow ? 1 : 0

    if (screen === 'sync') {
      if (delta) setReviewOffset(offset => move(offset, delta, lastReviewOffset + 1))
      if (key.pageUp || key.pageDown) setReviewOffset(offset =>
        move(offset, (key.pageUp ? -1 : 1) * reviewRows, lastReviewOffset + 1))
      if (key.return) sync(false)
      if (letter === 'o') ask('Type OVERWRITE to authorise updates', text => {
        if (text === 'OVERWRITE') sync(true)
        else setNotice('Overwrite permission was not granted.')
      })
      return
    }
    if (screen === 'settings') {
      if (letter === 'u') {
        setNotesOffset(0)
        setScreen('updates')
        return
      }
      if (delta) setRemoteCursor(index => move(index, delta, names.length))
      if (letter === 'r') action(() => reloadRemotes(selectedRemote))
      if (letter === 'a' || letter === 'e' && selectedRemote) {
        setWizardKeys(['Esc Cancel'])
        setWizard({remote: letter === 'e' ? selectedRemote : null})
        return
      }
      if (!selectedRemote) return
      if (letter === 't') action(async () => {
        setNotice('Testing ' + selectedRemote + '…')
        await command(['lsf', '--max-depth=1', '--', selectedRemote + ':'])
        setNotice('Connected to ' + selectedRemote + '.')
      })
      if (letter === 'd') ask('Type ' + selectedRemote + ' to remove its configuration', text => {
        if (text !== selectedRemote) return setNotice('Remote removal cancelled.')
        action(async () => {
          await withTransferLock(() => command(['config', 'delete', '--', selectedRemote]))
          setNotice('Removed ' + selectedRemote + ' from rclone config.')
          await reloadRemotes()
        })
      })
      return
    }
    if (screen === 'updates') {
      if (delta) setNotesOffset(offset => move(offset, delta, lastNotesOffset + 1))
      if (key.pageUp || key.pageDown) setNotesOffset(offset =>
        move(offset, (key.pageUp ? -1 : 1) * notesRows, lastNotesOffset + 1))
      if (letter === 'r' && !['checking', 'installing', 'ready'].includes(update.phase)) void checkForUpdate(true)
      if (key.return && canInstallUpdate) void applyUpdate(update.release)
      return
    }
    if (screen === 'jobs') {
      if (delta && !openedJob) setJobCursor(index => move(index, delta, history.length))
      if (key.return && !openedJob && selectedJob) {
        setLog([])
        setOpenedJob(selectedJob.id)
      }
      if (letter === 'c' && canCancelSelected) setCancelTarget(selectedJob)
      return
    }

    if (key.tab) setTreeFocus(focused => !focused)
    if (letter === '1' || letter === '2') {
      setLane(Number(letter) - 1)
      setTreeFocus(false)
    }
    if (letter === 'r') refresh()
    if (letter === 'g') {
      editBreadcrumb()
      return
    }
    if (treeFocus) {
      if (delta) setSidebarCursor(current => {
        const index = Math.max(0, sidebarRows.indexOf(current))
        return sidebarRows[move(index, delta, sidebarRows.length)]
      })
      if (key.rightArrow) toggleBranch(true)
      if (key.leftArrow) toggleBranch(false)
      if (key.return) {
        if (selectedLocation) navigate(selectedLocation.node)
        else openOverlay(sidebarRows[sidebarIndex])
      }
    } else {
      if (key.leftArrow) setLane(0)
      if (key.rightArrow) setLane(1)
      if (delta) changeCursor(delta)
      if (key.pageUp || key.pageDown) changeCursor((key.pageUp ? -1 : 1) * (height - 3))
      if (letter === ' ') reviewTransfer()
      if (key.backspace || (key.return && selected?.Name === '..')) navigate(parent(place))
      else if (key.return && paneCursor === -1) editBreadcrumb()
      else if (key.return && selected?.IsDir) navigate(child(place, selected.Name))
    }
  }, {isActive: !wizard || tooSmall})

  function sidebar() {
    const focused = screen === 'browse' && treeFocus
    return h(Box, {
      key: 'sidebar', width: sidebarWidth, height,
      backgroundColor: dimmed ? theme.inactiveSidebar : theme.sidebar,
      flexShrink: 0, paddingX: 1, flexDirection: 'column'
    },
    line('Locations', {bold: true, dimColor: dimmed}),
    ...visible(tree, Math.min(sidebarIndex, tree.length - 1), height - 5).map(([item, index]) => line(
      '  '.repeat(Math.min(8, item.depth)) + (item.branch ? '▾ ' : '▸ ') + item.label +
      (item.branch?.loading ? ' …' : ''), {
        key: item.id, inverse: focused && index === sidebarIndex, dimColor: dimmed
      }
    )),
    h(Box, {flexGrow: 1}),
    line('[J] Transfers', {bold: true, inverse: focused && sidebarCursor === 'jobs', dimColor: dimmed}),
    h(Progress, {operations, running, cancelling, percent, dimmed}),
    line(operations ? operations + ' in progress' : 'No active jobs', {dimColor: dimmed}),
    line('[M] Settings', {bold: true, inverse: focused && sidebarCursor === 'settings', dimColor: dimmed}))
  }

  function overlay(keys) {
    let contents
    if (wizard) {
      contents = [h(RemoteWizard, {
        remote: wizard.remote, names, width: popupWidth - 4, height: popupBodyHeight, active: !tooSmall, accent,
        onControls: setWizardKeys,
        onClose: () => setWizard(null),
        onSaved: name => {
          setWizard(null)
          setNotice('Saved remote ' + name + '.')
          action(() => reloadRemotes(name))
        }
      })]
    } else if (screen === 'sync') {
      const start = Math.min(reviewOffset, lastReviewOffset)
      contents = [
        line(lane === 0 ? 'Sync  Left → Right' : 'Sync  Right → Left', {bold: true, color: accent}),
        ...review.slice(start, start + reviewRows).map((row, index) => line(row, {key: index})),
        h(Box, {flexGrow: 1}),
        line(prompt ? 'Updates use rclone’s timestamps.' : 'Existing files are skipped by default.', {dimColor: true})
      ]
    } else if (screen === 'settings') {
      contents = [
        line('Remote settings', {bold: true, color: accent}),
        ...(names.length ? visible(names, remoteCursor, popupBodyHeight - (prompt ? 3 : 2))
          .map(([name, index]) => line(name + ':', {key: name, inverse: index === remoteCursor})) :
          [line('No rclone remotes configured.')]),
        h(Box, {flexGrow: 1}),
        !prompt && line('[U] Updates' + (update.release ? ' · ' + update.release.version +
          (update.phase === 'ready' ? ' ready' : ' available') : ''), {color: accent})
      ]
    } else if (screen === 'updates') {
      const release = update.release
      const start = Math.min(notesOffset, lastNotesOffset)
      contents = [
        line('Updates', {bold: true, color: accent}),
        line('Installed  ' + installedVersion),
        release && line('Available  ' + release.version + (release.size ? '  ·  ' + size(release.size) : '')),
        line(updateMessage(update) || ' ', {color: update.error ? 'red' : accent}),
        release && line('Release notes', {bold: true}),
        ...notes.slice(start, start + notesRows).map((note, index) => line(note, {key: index})),
        ...(release ? wrapAnsi(release.url, popupWidth - 4, {hard: true}).split('\n')
          .map((value, index) => line(value, {key: 'url-' + index, dimColor: true})) : [])
      ]
    } else if (cancelTarget) {
      contents = [
        line('Cancel transfer?', {bold: true, color: accent}),
        line('Source  ' + location(cancelTarget.source), {wrap: 'truncate-middle'}),
        line('To      ' + location(cancelTarget.destination), {wrap: 'truncate-middle'}),
        line('Files already copied will stay at the destination.', {dimColor: true})
      ]
    } else if (openedJob) {
      const job = selectedJob
      contents = [
        line('Transfer · ' + (job?.phase || 'unknown'), {bold: true, color: accent}),
        line(job ? 'Source  ' + location(job.source) : 'Transfer record unavailable', {wrap: 'truncate-middle'}),
        job ? line('To      ' + location(job.destination), {wrap: 'truncate-middle'}) : null,
        line(job?.error || (job?.overwrite ? 'Updates authorised' : 'Copy missing files'), {
          color: job?.error ? 'red' : undefined
        }),
        ...(log.length ? log.slice(-(popupBodyHeight - 4)).map((entry, index) =>
          line(formatLog(entry), {key: index, dimColor: true})) :
          [line('No rclone output yet.', {dimColor: true})])
      ]
    } else {
      contents = [
        line('Transfers', {bold: true, color: accent}),
        ...(history.length ? visible(history, jobCursor, popupBodyHeight - 2).map(([job, index]) =>
          line(job.phase.padEnd(13) + location(job.source) + ' → ' + location(job.destination), {
            key: job.id, inverse: index === jobCursor, wrap: 'truncate-middle'
          })) : [line('No transfers yet.')]),
        h(Box, {flexGrow: 1}),
        line(stateDir, {dimColor: true, wrap: 'truncate-middle'})
      ]
    }
    if (prompt) {
      contents.push(line(prompt.label, {wrap: 'truncate-middle', color: accent}),
        line(value + '▏', {wrap: 'truncate-start'}))
    }
    return h(Popup, {rows, width: popupWidth, panelHeight, accent, muted: theme.muted, keys}, ...contents)
  }

  function body() {
    return h(Box, {width: '100%', height, backgroundColor: dimmed ? theme.backdrop : undefined},
      sidebar(),
      ...places.map((folder, index) => h(Pane, {
        key: index,
        focused: screen === 'browse' && !treeFocus && lane === index,
        dimmed, accent,
        place: folder, result: folders[index], listing: listings[index],
        cursor: Math.min(cursors[index], listings[index].length - 1), height,
        width: index === 0 ? leftWidth : mainWidth - leftWidth, editor: lane === index ? editor : null
      })))
  }

  let keys
  if (wizard) keys = wizardKeys
  else if (cancelTarget) keys = ['Enter Cancel transfer', 'Esc Keep transfer']
  else if (editor || prompt) keys = ['Enter Confirm', 'Esc Cancel', 'Ctrl+U Clear']
  else if (screen === 'sync') {
    keys = ['Enter Copy', 'O Allow updates', 'Esc Close', 'Q Quit']
    if (lastReviewOffset) keys.unshift('↑↓ Scroll')
  } else if (screen === 'settings') {
    keys = ['↑↓ Select', 'A Add', 'E Edit', 'D Remove', 'T Test', 'R Reload', 'U Updates', 'Esc Back', 'Q Quit']
    if (stringWidth(keyLegend(keys, popupWidth - 4)) > popupWidth - 4) {
      keys = ['↑↓', 'A Add', 'E Edit', 'D Del', 'T Test', 'R', 'U Updates', 'Esc', 'Q Quit']
    }
  } else if (screen === 'updates') {
    keys = []
    if (lastNotesOffset) keys.push('↑↓ Notes')
    if (canInstallUpdate) keys.push('Enter Install')
    if (!['checking', 'installing', 'ready'].includes(update.phase)) keys.push('R Check now')
    keys.push('Esc Settings')
  } else if (screen === 'jobs') {
    keys = openedJob ? [] : ['↑↓ Select', 'Enter View log']
    if (canCancelSelected) keys.push('C Cancel')
    keys.push(openedJob ? 'Esc Back' : 'Esc Close', 'Q Quit')
  } else if (treeFocus) {
    keys = ['Tab Pane', '↑↓ Select', '←→ Tree', 'Enter Open', 'G Go', 'R Refresh', 'Q Quit']
  } else {
    keys = ['Tab Sidebar', '↑↓ Select', paneCursor === -1 ? '↵ Edit' : '↵ Open', 'G Go',
      'R Refresh', 'Space Sync', 'Q Quit']
  }
  return h(Box, {flexDirection: 'column', width: '100%'},
    tooSmall ? line('Remotes needs a 64 × 17 terminal. Q Quit.') : null,
    h(Box, {display: tooSmall ? 'none' : 'flex', flexDirection: 'column'},
    body(),
    line(notice || (update.phase === 'available' ? update.release.version + ' available · M Settings, U Updates' :
      update.phase === 'ready' ? 'Update installed. Reopen Remotes to use it.' : ' '),
    {color: busy ? 'yellow' : undefined}),
    line(dimmed ? ' ' : keyLegend(keys, columns), {color: theme.muted}),
    dimmed ? overlay(keys) : null))
}
