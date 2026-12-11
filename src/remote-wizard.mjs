import {createElement as h, useEffect, useState} from 'react'
import {Box, Text, useInput} from 'ink'
import wrapAnsi from 'wrap-ansi'
import {errorMessage} from './rclone.mjs'
import {
  configureRemote, discardRemote, isSecret, listProviders, optionDefault, prepareRemote, saveRemote
} from './remote-config.mjs'
import {editText, startEdit, TextInput} from './text-input.mjs'

const saving = 'Saving remote…'
const clean = value => String(value).replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
const line = (value, props) => h(Text, {wrap: 'truncate-end', ...props}, clean(value))

function optionTitle(option) {
  const titles = {
    pass: 'Password',
    config_fs_advanced: 'Advanced options',
    config_is_local: 'Authorize in a browser on this machine?',
    config_refresh_token: 'Refresh the stored authorization?',
    config_token: 'Authorization result',
    config_verification_code: 'Verification code',
    config_driveid: 'Drive ID',
    config_driveid_fixed: 'Drive ID'
  }
  return titles[option.Name] ?? option.Name.charAt(0).toUpperCase() + option.Name.slice(1).replaceAll('_', ' ')
}

function isBoolean(option) {
  return option?.Type === 'bool' || typeof option?.Default === 'boolean'
}

function optionChoices(option) {
  if (!option || isSecret(option)) return []
  if (isBoolean(option)) {
    return [{Value: 'true', Help: 'Yes'}, {Value: 'false', Help: 'No'}]
  }
  const examples = option.Examples || []
  const initial = optionDefault(option)
  if (option.Exclusive && initial && !examples.some(example => example.Value === initial)) {
    return [{Value: initial, Help: 'Current value'}, ...examples]
  }
  return examples
}

function list(items, selected, count, render) {
  const offset = Math.max(0, selected - count + 1)
  return items.slice(offset, offset + count).map((item, index) =>
    render(item, index + offset === selected, index + offset))
}

function helpLines(text, width) {
  const safe = String(text || '').replace(/[^\S\n]/g, ' ')
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, '')
  return safe.trim() ? wrapAnsi(safe.trim(), Math.max(8, width), {hard: true}).split('\n') : []
}

export function RemoteWizard({remote, names, width, height, active, accent, onControls, onClose, onSaved}) {
  const [setup, setSetup] = useState({phase: remote ? 'start' : 'name', name: remote || ''})
  const [{editor, selected}, setInput] = useState(() => ({editor: startEdit(''), selected: -1}))
  const [helpOffset, setHelpOffset] = useState(0)
  const [working, setWorking] = useState('')
  const [message, setMessage] = useState('')
  const [authUrl, setAuthUrl] = useState('')
  const [session] = useState(() => ({controller: new AbortController(), draft: null, pending: null}))
  const {phase, name, providers, response} = setup
  const option = response?.Option
  const choices = optionChoices(option)
  const exclusive = choices.length > 0 && (option.Exclusive || isBoolean(option))
  const secret = option && isSecret(option)
  const text = editor.text.join('')
  const query = text.toLowerCase().trim()
  const filtered = phase === 'provider'
    ? providers.filter(item => item.id.includes(query) || item.label.toLowerCase().includes(query))
      .sort((a, b) => Number(b.id === query) - Number(a.id === query))
    : []
  const stored = Boolean(secret && optionDefault(option))
  const keepStored = stored && !text
  const hasEditor = Boolean(option && !exclusive)
  const choiceDetail = choices[selected]?.Help?.split('\n').slice(1).join('\n')
  const help = helpLines([response?.Error, option?.Help, choiceDetail].filter(Boolean).join('\n\n'), width)
  const available = Math.max(0, height - 2 - Number(hasEditor) - Number(stored) - Number(Boolean(message)))
  const rowsForChoices = Math.min(choices.length, help.length ? Math.ceil(available / 2) : available)
  const helpHeight = available - rowsForChoices
  const firstHelpRow = Math.min(helpOffset, Math.max(0, help.length - helpHeight))
  const canScrollHelp = help.length > helpHeight
  const canSelect = phase === 'provider' || phase === 'question' && choices.length > 0

  useEffect(() => {
    const keys = []
    if (working !== saving) {
      if (!working && phase !== 'error') {
        if (canSelect) keys.push('↑↓ Choose')
        const action = phase === 'save' ? 'Save' : phase === 'start' ? 'Retry' : keepStored ? 'Keep' : 'Continue'
        keys.push('Enter ' + action)
        if (phase === 'question' && stored) keys.push('Ctrl+X Clear')
        if (phase === 'question' && canScrollHelp) keys.push('PgUp/PgDn Help')
      }
      keys.push('Esc Cancel')
    }
    onControls(keys)
  }, [working, phase, canSelect, keepStored, stored, canScrollHelp, onControls])

  function run(label, task, complete) {
    if (session.pending) return
    const {signal} = session.controller
    setWorking(label)
    setMessage('')
    setAuthUrl('')
    session.pending = Promise.resolve().then(() => task(signal))
      .then(result => { if (!signal.aborted) complete(result) })
      .catch(error => { if (!signal.aborted) setMessage(errorMessage(error)) })
      .finally(() => {
        session.pending = null
        if (!signal.aborted) setWorking('')
      })
  }

  function showResponse(next) {
    const field = next.Option
    const nextChoices = optionChoices(field)
    const useHeadless = field?.Name === 'config_is_local' && (process.env.SSH_CONNECTION || process.env.SSH_TTY)
    const initial = field && !isSecret(field) ? (useHeadless ? 'false' : optionDefault(field)) : ''
    let selected = nextChoices.findIndex(choice => choice.Value === initial)
    if (selected < 0 && nextChoices.length && (field.Exclusive || isBoolean(field))) selected = 0
    setSetup(old => ({
      ...old,
      phase: next.State ? 'question' : next.Error ? 'error' : 'save',
      response: next
    }))
    setHelpOffset(0)
    setInput({editor: startEdit(nextChoices[selected]?.Value ?? initial), selected})
  }

  function begin(name, type) {
    run('Opening configuration…', async signal => {
      if (session.draft) {
        await discardRemote(session.draft)
        session.draft = null
      }
      session.draft = await prepareRemote(name, type, signal)
      return configureRemote(session.draft, null, '', {signal})
    }, showResponse)
  }

  useEffect(() => {
    if (remote) begin(remote)
    return () => {
      session.controller.abort()
      void Promise.resolve(session.pending).finally(() => session.draft && discardRemote(session.draft))
        .catch(() => {})
    }
  }, [])

  function answer(value, keep = false) {
    if (['config_token', 'config_verification_code'].includes(option?.Name)) value = value.trim()
    if (option?.Required && !value) {
      setMessage('Enter a value to continue.')
      return
    }
    const browser = option?.Name === 'config_is_local' && value === 'true'
    run(browser ? 'Waiting for browser authorization…' : 'Applying answer…',
      signal => configureRemote(session.draft, response, value, {
        signal, keep,
        onAuthUrl: url => { if (!signal.aborted) setAuthUrl(url) }
      }), showResponse)
  }

  function inputText(input, key) {
    setInput(old => {
      const editor = editText(old.editor, input, key)
      const value = editor.text.join('')
      const selected = phase === 'provider' ? 0 : choices.findIndex(choice => choice.Value === value)
      return {editor, selected}
    })
    if (message) setMessage('')
  }

  useInput((input, key) => {
    if (key.escape) {
      if (working !== saving) onClose()
      return
    }
    if (session.pending) return
    const delta = Number(key.downArrow) - Number(key.upArrow)
    if (phase === 'name') {
      if (!key.return) return inputText(input, key)
      const name = text.trim()
      if (!name) return setMessage('Enter a name for the remote.')
      if (name.startsWith('-')) return setMessage('Start the name without a dash.')
      if (!/^[\w. -]+$/.test(name)) return setMessage('Use letters, digits, spaces, . _ or -')
      if (names.some(existing => existing.toLowerCase() === name.toLowerCase())) {
        return setMessage('A remote named ' + name + ' already exists.')
      }
      run('Loading providers…', listProviders, providers => {
        setSetup({phase: 'provider', name, providers})
        setInput({editor: startEdit(''), selected: 0})
      })
    } else if (phase === 'provider') {
      if (key.return) {
        const provider = filtered[selected]
        if (provider) begin(name, provider.id)
      } else if (delta) {
        setInput(old => ({...old, selected: Math.max(0, Math.min(filtered.length - 1, old.selected + delta))}))
      } else {
        inputText(input, key)
      }
    } else if (phase === 'question') {
      if (key.pageDown || key.pageUp) {
        setHelpOffset(old => Math.max(0, Math.min(help.length - helpHeight,
          old + (key.pageDown ? helpHeight : -helpHeight))))
      } else if (!option && key.return) {
        answer('')
      } else if (key.return) {
        if (secret && !text) answer(optionDefault(option), true)
        else answer(text)
      } else if (key.ctrl && input === 'x' && secret) {
        answer('')
      } else if (delta && choices.length) {
        setInput(old => {
          const selected = Math.max(0, Math.min(choices.length - 1, old.selected + delta))
          return {selected, editor: startEdit(choices[selected].Value)}
        })
        setHelpOffset(0)
        setMessage('')
      } else if (!exclusive && option) {
        inputText(input, key)
      }
    } else if (phase === 'save' && key.return) {
      run(saving, signal => saveRemote(session.draft, signal), () => onSaved(name))
    } else if (phase === 'start' && key.return) {
      begin(remote)
    }
  }, {isActive: active})

  const title = remote ? 'Edit remote · ' + remote : name ? 'Set up remote · ' + name : 'Add remote'
  let contents
  if (working) {
    contents = [
      line(working),
      ...(authUrl ? helpLines('Open this URL in your browser:\n' + authUrl, width)
        .slice(0, height - 2).map((entry, index) => line(entry, {key: index})) : [])
    ]
  } else if (phase === 'name') {
    contents = [line('Remote name'), h(TextInput, {editor, width})]
  } else if (phase === 'provider') {
    contents = [
      line('Provider · type to filter'),
      h(TextInput, {editor, width}),
      ...(filtered.length ? list(filtered, selected, height - 3 - Number(Boolean(message)), (item, current) =>
        line(item.id + '  ' + item.label, {key: item.id, inverse: current})) : [line('No matching providers.')])
    ]
  } else if (phase === 'question') {
    contents = [
      line(option ? optionTitle(option) + (option.Required ? ' (required)' : '') : 'Review rclone’s response', {bold: true}),
      hasEditor ? h(TextInput, {editor, width, masked: secret}) : null,
      ...list(choices, selected, rowsForChoices, (choice, current, index) =>
        line(choice.Help ? choice.Help.split('\n')[0] + (choice.Value === 'true' || choice.Value === 'false'
          ? '' : ' · ' + choice.Value) : choice.Value, {key: 'choice:' + index, inverse: current})),
      stored ? line('Stored value available', {dimColor: true}) : null,
      ...help.slice(firstHelpRow, firstHelpRow + helpHeight).map((entry, index) =>
        line(entry || ' ', {
          key: 'help:' + index,
          color: response.Error && firstHelpRow + index === 0 ? 'yellow' : undefined,
          dimColor: !response.Error
        }))
    ]
  } else if (phase === 'save') {
    contents = [line('Save remote ' + name + '?', {bold: true})]
  } else if (phase === 'error') {
    contents = helpLines(response.Error, width).slice(0, height - 1)
      .map((entry, index) => line(entry, {key: index, color: 'yellow'}))
  } else {
    contents = []
  }
  return h(Box, {flexDirection: 'column', width: '100%'},
    line(title, {bold: true, color: accent}),
    ...contents,
    message ? line(message, {color: 'yellow'}) : null)
}
