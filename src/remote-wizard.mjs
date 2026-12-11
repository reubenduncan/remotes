import {createElement as h, useEffect, useState} from 'react'
import {Box, Text, useInput} from 'ink'
import {errorMessage} from './rclone.mjs'
import {
  advanceRemoteForm, applyRemoteForm, configureRemote, discardRemote, isSecret, listProviders,
  optionDefault, prepareRemote, saveRemote
} from './remote-config.mjs'
import {
  choiceLabel, choiceOnly, chooseOption, helpLines, optionChoices, optionTitle, startOptionEdit, visibleItems
} from './remote-fields.mjs'
import {RemoteForm} from './remote-form.mjs'
import {editText, startEdit, TextInput} from './text-input.mjs'

const saving = 'Saving remote…'
const clean = value => String(value).replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
const line = (value, props) => h(Text, {wrap: 'truncate-end', ...props}, clean(value))

export function RemoteWizard({
  remote, names, width, height, active, accent, loadProviders = listProviders, onControls, onClose, onSaved
}) {
  const [setup, setSetup] = useState({phase: remote ? 'start' : 'name', name: remote || ''})
  const [{editor, selected}, setInput] = useState(() => ({editor: startEdit(''), selected: -1}))
  const [helpOffset, setHelpOffset] = useState(0)
  const [working, setWorking] = useState('')
  const [message, setMessage] = useState('')
  const [authUrl, setAuthUrl] = useState('')
  const [session] = useState(() => ({controller: new AbortController(), draft: null, pending: null, form: null}))
  const {phase, name, providers, provider, response} = setup
  const option = response?.Option
  const choices = optionChoices(option)
  const exclusive = choiceOnly(option, choices)
  const secret = option && isSecret(option)
  const text = editor.text.join('')
  const query = text.toLowerCase().trim()
  const filtered = phase === 'provider'
    ? providers.filter(item => !item.hidden && (item.id.includes(query) || item.label.toLowerCase().includes(query)))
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
    if (phase === 'form') return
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
    setSetup(old => ({
      ...old,
      phase: next.State ? 'question' : next.Error ? 'error' : 'save',
      response: next
    }))
    setHelpOffset(0)
    setInput(startOptionEdit(field, nextChoices, useHeadless ? 'false' : undefined))
  }

  function begin(name, selectedProvider) {
    run('Opening configuration…', async signal => {
      if (session.draft) {
        await discardRemote(session.draft)
        session.draft = null
      }
      session.draft = await prepareRemote(name, selectedProvider?.id, signal)
      const metadata = selectedProvider || (await loadProviders(signal))
        .find(item => item.id === session.draft.current.type)
      if (!metadata) throw new Error('rclone did not describe the provider for this remote.')
      return metadata
    }, provider => setSetup({phase: 'form', name, provider}))
  }

  function submitForm(form) {
    if (session.pending) return
    session.form = form
    run('Applying settings…', signal => applyRemoteForm(session.draft, form, {signal}), showResponse)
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
    run(browser ? 'Waiting for browser authorization…' : 'Applying answer…', async signal => {
      const options = {
        signal, keep,
        onAuthUrl: url => { if (!signal.aborted) setAuthUrl(url) }
      }
      const next = await configureRemote(session.draft, response, value, options)
      return advanceRemoteForm(session.draft, session.form, next, options)
    }, showResponse)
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
      run('Loading providers…', loadProviders, providers => {
        setSetup({phase: 'provider', name, providers})
        setInput({editor: startEdit(''), selected: 0})
      })
    } else if (phase === 'provider') {
      if (key.return) {
        const provider = filtered[selected]
        if (provider) begin(name, provider)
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
        setInput(old => chooseOption(choices, old.selected, delta))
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
  }, {isActive: active && phase !== 'form'})

  const title = remote ? 'Edit remote · ' + remote : name ? 'Set up remote · ' + name : 'Add remote'
  if (phase === 'form') {
    return h(RemoteForm, {
      title, provider, current: session.draft.current, active, width, height, accent, working, message,
      onControls, onClose, onContinue: submitForm
    })
  }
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
      ...(filtered.length ? visibleItems(filtered, selected, height - 3 - Number(Boolean(message)), (item, current) =>
        line(item.id + '  ' + item.label, {key: item.id, inverse: current})) : [line('No matching providers.')])
    ]
  } else if (phase === 'question') {
    contents = [
      line(option ? optionTitle(option) + (option.Required ? ' (required)' : '') : 'Review rclone’s response', {bold: true}),
      hasEditor ? h(TextInput, {editor, width, masked: secret}) : null,
      ...visibleItems(choices, selected, rowsForChoices, (choice, current, index) =>
        line(choiceLabel(choice), {key: 'choice:' + index, inverse: current})),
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
