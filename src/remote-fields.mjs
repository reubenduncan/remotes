import wrapAnsi from 'wrap-ansi'
import {isSecret, matchesProvider, optionDefault} from './remote-config.mjs'
import {startEdit} from './text-input.mjs'

const titles = {
  pass: 'Password',
  client_id: 'Client ID',
  drive_id: 'Drive ID',
  config_fs_advanced: 'Advanced options',
  config_is_local: 'Authorize in a browser on this machine?',
  config_refresh_token: 'Refresh the stored authorization?',
  config_token: 'Authorization result',
  config_verification_code: 'Verification code',
  config_driveid: 'Drive ID',
  config_driveid_fixed: 'Drive ID'
}

export function optionTitle(option) {
  return Object.hasOwn(titles, option.Name) ? titles[option.Name] :
    option.Name.charAt(0).toUpperCase() + option.Name.slice(1).replaceAll('_', ' ')
}

function isBoolean(option) {
  return option.Type === 'bool' || typeof option.Default === 'boolean'
}

export function choiceOnly(option, choices) {
  return choices.length > 0 && (option.Exclusive || isBoolean(option))
}

export function optionChoices(option, value, provider) {
  if (!option || isSecret(option)) return []
  if (isBoolean(option)) return [{Value: 'true', Help: 'Yes'}, {Value: 'false', Help: 'No'}]
  const examples = (option.Examples || []).filter(example => matchesProvider(example.Provider, provider))
  const initial = value ?? optionDefault(option)
  if (option.Exclusive && initial && !examples.some(example => example.Value === initial)) {
    return [{Value: initial, Help: 'Current value'}, ...examples]
  }
  return examples
}

export function startOptionEdit(option, choices, initial) {
  const value = option && !isSecret(option) ? initial ?? optionDefault(option) : ''
  let selected = choices.findIndex(choice => choice.Value === value)
  if (selected < 0 && choiceOnly(option, choices)) selected = 0
  return {editor: startEdit(choices[selected]?.Value ?? value), selected}
}

export function chooseOption(choices, selected, delta) {
  const index = Math.max(0, Math.min(choices.length - 1, selected + delta))
  return {selected: index, editor: startEdit(choices[index].Value)}
}

export function choiceLabel(choice) {
  if (!choice.Help) return choice.Value
  const label = choice.Help.split('\n')[0]
  return choice.Value === 'true' || choice.Value === 'false' ? label : label + ' · ' + choice.Value
}

export function visibleItems(items, selected, count, render) {
  const offset = Math.max(0, selected - count + 1)
  return items.slice(offset, offset + count).map((item, index) =>
    render(item, index + offset === selected, index + offset))
}

export function helpLines(text, width) {
  const safe = String(text || '').replace(/[^\S\n]/g, ' ')
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, '')
  return safe.trim() ? wrapAnsi(safe.trim(), Math.max(8, width), {hard: true}).split('\n') : []
}
