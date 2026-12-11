import path from 'node:path'
import stringWidth from 'string-width'

const separator = ' › '
const segmenter = new Intl.Segmenter()

function shorten(part, width, keepEnd = false) {
  if (stringWidth(part) <= width) return part
  const characters = Array.from(segmenter.segment(part), ({segment}) => segment)
  if (keepEnd) characters.reverse()
  const kept = []
  let remaining = width - 1
  for (const character of characters) {
    remaining -= stringWidth(character)
    if (remaining < 0) break
    kept.push(character)
  }
  return keepEnd ? '…' + kept.reverse().join('') : kept.join('') + '…'
}

export function breadcrumb(place, width) {
  const isLocal = place.remote === null
  const root = isLocal ? path.parse(place.dir).root : place.remote + ':' + (place.dir.startsWith('/') ? '/' : '')
  const segments = isLocal ? place.dir.slice(root.length).split(path.sep) : place.dir.split('/')
  const parts = [root, ...segments.filter(Boolean)]
    .map(part => part.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' '))
  const full = parts.join(separator)
  if (width <= 0) return ''
  if (stringWidth(full) <= width) return full
  if (parts.length === 1 || width < 5) return shorten(full, width)

  const first = parts[0]
  const last = parts.at(-1)
  if (parts.length > 2) {
    for (let head = Math.min(2, parts.length - 2); head > 0; head--) {
      const prefix = parts.slice(0, head).join(separator)
      const gap = [' › … › ', ' … ', '…'].find(gap => stringWidth(prefix + gap + last) <= width)
      if (!gap) continue
      let tail = parts.length - 1
      while (tail > head + 1 &&
          stringWidth(prefix + gap + parts.slice(tail - 1).join(separator)) <= width) {
        tail--
      }
      return prefix + gap + parts.slice(tail).join(separator)
    }
  } else if (stringWidth(first + '›' + last) <= width) {
    return first + '›' + last
  }

  // Use a narrower gap first, then fit the endpoints if they are themselves too wide.
  const gap = parts.length > 2 ? ' … ' : separator
  const budget = width - stringWidth(gap)
  const firstShare = Math.min(stringWidth(first), Math.ceil(budget / 2))
  const lastShare = Math.min(stringWidth(last), budget - firstShare)
  return shorten(first, budget - lastShare) + gap + shorten(last, lastShare, true)
}
