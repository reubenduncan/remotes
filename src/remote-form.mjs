import {createElement as h, useEffect, useState} from 'react'
import {Box, Text, useInput} from 'ink'
import {
  choiceLabel, choiceOnly, chooseOption, helpLines, optionChoices, optionTitle, startOptionEdit, visibleItems
} from './remote-fields.mjs'
import {isSecret, optionDefault, providerOptions} from './remote-config.mjs'
import {editText, TextInput} from './text-input.mjs'

const clean = value => String(value).replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
const line = (value, props = {}) => h(Text, {wrap: 'truncate-end', ...props}, clean(value))
const fieldKey = option => option.Name + ':' + (option.Provider || '')
const advancedRow = Symbol('advanced options')

export function RemoteForm({
  title, provider, current, width, height, active, accent, working, message, onControls, onClose, onContinue
}) {
  const [changes, setChanges] = useState(() => new Map())
  const [cursor, setCursor] = useState(0)
  const [advanced, setAdvanced] = useState(false)
  const [editing, setEditing] = useState(null)
  const original = option => current[option.Name] ?? optionDefault(option)
  const fieldValue = option => changes.get(fieldKey(option)) ?? original(option)
  const providerField = provider.options.find(option => option.Name === 'provider')
  const selectedProvider = providerField ? fieldValue(providerField) : ''
  const fields = providerOptions(provider, selectedProvider)
  const advancedFields = fields.filter(option => option.Advanced)
  const rows = fields.filter(option => !option.Advanced)
  if (advancedFields.length) rows.push(advancedRow)
  if (advanced) rows.push(...advancedFields)
  const index = Math.max(0, Math.min(rows.length - 1, cursor))
  const selected = rows[index]
  const onAdvancedRow = selected === advancedRow
  const field = editing?.field
  const isEditing = Boolean(editing)
  const choices = field ? optionChoices(field, fieldValue(field), selectedProvider) : []
  const exclusive = choiceOnly(field, choices)
  const secret = field && isSecret(field)
  const canClearSecret = secret && Boolean(fieldValue(field))

  useEffect(() => {
    if (working) {
      onControls(['Esc Cancel'])
    } else if (isEditing) {
      const keys = choices.length ? ['↑↓ Choose'] : []
      keys.push('Enter Apply')
      if (canClearSecret) keys.push('Ctrl+X Clear')
      keys.push('Esc Back')
      onControls(keys)
    } else {
      const keys = rows.length
        ? [width < 58 ? '↑↓' : '↑↓ Select', onAdvancedRow ? 'Enter Toggle' : 'Enter Edit']
        : []
      if (advancedFields.length) keys.push('A Advanced')
      keys.push('Ctrl+S Continue', 'Esc Cancel')
      onControls(keys)
    }
  }, [working, isEditing, choices.length, canClearSecret, rows.length, advancedFields.length,
    onAdvancedRow, width, onControls])

  function editField(option) {
    const value = fieldValue(option)
    setEditing({field: option, ...startOptionEdit(option, optionChoices(option, value, selectedProvider), value)})
  }

  function applyField(value) {
    setChanges(old => {
      const next = new Map(old)
      const key = fieldKey(field)
      if (value === original(field) && !(field.IsPassword && value)) next.delete(key)
      else next.set(key, value)
      return next
    })
    setEditing(null)
  }

  function continueForm() {
    const changed = fields.filter(option => changes.has(fieldKey(option)))
    onContinue({
      fields: new Set(fields.map(option => option.Name)),
      values: new Map(changed.map(option => [option.Name, changes.get(fieldKey(option))])),
      advanced: changed.some(option => option.Advanced)
    })
  }

  function toggleAdvanced() {
    setCursor(rows.indexOf(advancedRow) + Number(!advanced))
    setAdvanced(!advanced)
  }

  useInput((input, key) => {
    if (key.escape) {
      if (editing && !working) setEditing(null)
      else onClose()
      return
    }
    if (working) return
    const delta = Number(key.downArrow) - Number(key.upArrow)
    if (editing) {
      if (key.return) {
        const value = editing.editor.text.join('')
        if (secret && !value) setEditing(null)
        else applyField(value)
      } else if (key.ctrl && input === 'x' && secret) {
        applyField('')
      } else if (delta && choices.length) {
        setEditing(old => ({...old, ...chooseOption(choices, old.selected, delta)}))
      } else if (!exclusive) {
        setEditing(old => {
          const editor = editText(old.editor, input, key)
          return {...old, editor, selected: choices.findIndex(choice => choice.Value === editor.text.join(''))}
        })
      }
    } else if (key.ctrl && input === 's') {
      continueForm()
    } else if (delta || key.pageUp || key.pageDown) {
      const step = delta || (key.pageUp ? -1 : 1) * Math.max(1, height - 5)
      setCursor(Math.max(0, Math.min(rows.length - 1, index + step)))
    } else if ((key.return && onAdvancedRow) ||
        (advancedFields.length && !key.ctrl && input.toLowerCase() === 'a')) {
      toggleAdvanced()
    } else if (key.return && selected) {
      editField(selected)
    }
  }, {isActive: active})

  const available = height - 2 - Number(Boolean(message))
  const labelWidth = Math.min(28, Math.floor(width * 0.42))
  function formRows(count) {
    return visibleItems(rows, index, count, (option, focused) => {
      if (option === advancedRow) {
        return line((advanced ? 'Hide' : 'Show') + ' advanced options (' + advancedFields.length + ')',
          {key: 'advanced', color: accent, inverse: active && focused})
      }
      const value = fieldValue(option)
      const display = value ? isSecret(option) ? '••••••••' : value : option.Required ? 'Required' : 'Not set'
      return h(Box, {key: option.Name},
        h(Box, {width: labelWidth, flexShrink: 0}, line(optionTitle(option), {inverse: active && focused})),
        h(Box, {width: width - labelWidth, flexShrink: 0},
          line(display, {inverse: active && focused, wrap: 'truncate-middle'})))
    })
  }

  let contents
  if (working) {
    contents = [line(working)]
  } else if (editing) {
    const context = formRows(Math.min(5, Math.floor(available / 3)))
    const help = helpLines(field.Help, width).slice(0, choices.length ? 2 : 3)
    const status = canClearSecret ? 'Value set. Leave blank to keep it.' : ''
    const choiceRows = Math.max(0,
      available - context.length - help.length - 1 - Number(!exclusive) - Number(Boolean(status)))
    contents = [
      ...context,
      line(optionTitle(field) + (field.Required ? ' (required)' : ''), {bold: true}),
      !exclusive && h(TextInput, {editor: editing.editor, width, masked: secret}),
      ...visibleItems(choices, editing.selected, choiceRows, (choice, current, index) =>
        line(choiceLabel(choice), {key: index, inverse: current})),
      status && line(status, {dimColor: true}),
      ...help.map((row, index) => line(row, {key: 'help:' + index, dimColor: true}))
    ]
  } else {
    const help = selected && selected !== advancedRow
      ? helpLines(selected.Help, width).slice(0, 2) : []
    contents = [
      ...(rows.length ? formRows(available - help.length) : [line('This provider has no editable options.')]),
      ...help.map((row, index) => line(row, {key: 'help:' + index, dimColor: true}))
    ]
  }

  return h(Box, {flexDirection: 'column', width: '100%'},
    line(title, {bold: true, color: accent}),
    line(provider.label + ' (' + provider.id + ')', {dimColor: true}),
    ...contents,
    message && line(message, {color: 'yellow'}))
}
