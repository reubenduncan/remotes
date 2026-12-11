import {createElement as h} from 'react'
import {Box, Text} from 'ink'
import stringWidth from 'string-width'

const segmenter = new Intl.Segmenter()
const characters = value => Array.from(segmenter.segment(value), item => item.segment)
const display = value => value.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')

export function startEdit(value) {
  const text = characters(value)
  return {text, cursor: text.length}
}

export function editText({text, cursor}, input, key) {
  if (key.home || key.ctrl && input === 'a') return {text, cursor: 0}
  if (key.end || key.ctrl && input === 'e') return {text, cursor: text.length}
  if (key.leftArrow) return {text, cursor: Math.max(0, cursor - 1)}
  if (key.rightArrow) return {text, cursor: Math.min(text.length, cursor + 1)}
  if (key.ctrl && input === 'u') return startEdit('')

  // Ink reports the DEL byte sent by most terminal Backspace keys as delete.
  if ((key.backspace || key.delete) && cursor > 0) {
    return {text: [...text.slice(0, cursor - 1), ...text.slice(cursor)], cursor: cursor - 1}
  }
  if (key.ctrl && input === 'd') {
    return {text: [...text.slice(0, cursor), ...text.slice(cursor + 1)], cursor}
  }
  if (input && !key.ctrl && !key.meta && !key.tab) {
    const prefix = text.slice(0, cursor).join('') + display(input)
    return {text: characters(prefix + text.slice(cursor).join('')), cursor: characters(prefix).length}
  }
  return {text, cursor}
}

export function TextInput({editor, width, masked = false}) {
  const {cursor} = editor
  const text = editor.text.map(character => masked ? '•' : display(character))
  const caret = text[cursor] || ' '
  const following = text.slice(cursor + 1).join('')
  const rightSpace = Math.min(4, stringWidth(following))
  const beforeLimit = width - 2 - stringWidth(caret) - rightSpace
  let start = cursor
  let beforeWidth = 0
  while (start > 0) {
    const charWidth = stringWidth(text[start - 1])
    const ellipsisWidth = start > 1 ? 1 : 0
    if (beforeWidth + charWidth + ellipsisWidth > beforeLimit) break
    beforeWidth += charWidth
    start--
  }
  const before = (start > 0 ? '…' : '') + text.slice(start, cursor).join('')
  return h(Box, {backgroundColor: '#24383e', paddingX: 1, width: '100%'},
    h(Text, {color: 'white', wrap: 'truncate-end'},
      before, h(Text, {inverse: true}, caret), following))
}
