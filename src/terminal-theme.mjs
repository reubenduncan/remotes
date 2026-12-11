const backgroundReply = /\x1b\]11;rgb:([\da-f]{1,4})\/([\da-f]{1,4})\/([\da-f]{1,4})(?:\x07|\x1b\\)/i

function readBackground(input, output) {
  return new Promise(resolve => {
    const wasRaw = input.isRaw
    let buffered = Buffer.alloc(0)
    const timer = setTimeout(finish, 180)

    function finish(reply) {
      clearTimeout(timer)
      input.pause()
      input.removeListener('data', read)
      input.setRawMode(wasRaw)
      if (reply) {
        buffered = Buffer.concat([
          buffered.subarray(0, reply.index),
          buffered.subarray(reply.index + reply[0].length)
        ])
      }
      if (buffered.length) input.unshift(buffered)
      resolve(reply?.slice(1).map(hex => Math.round(parseInt(hex, 16) * 255 / (16 ** hex.length - 1))))
    }

    function read(chunk) {
      buffered = Buffer.concat([buffered, chunk])
      const reply = backgroundReply.exec(buffered.toString('latin1'))
      if (reply || buffered.length > 4096) finish(reply)
    }

    input.setRawMode(true)
    input.on('data', read)
    // OSC 11 queries the terminal's default background without changing it.
    output.write('\x1b]11;?\x1b\\')
  })
}

export async function terminalTheme(input, output, env = process.env) {
  const preference = env.REMOTES_THEME?.toLowerCase()
  const forced = preference === 'light' || preference === 'dark'
  const canQuery = input.isTTY && output.isTTY && env.TERM &&
    !/^(dumb|linux)$/i.test(env.TERM) && (env.NO_COLOR === undefined || env.FORCE_COLOR)
  const background = !forced && canQuery ? await readBackground(input, output) : undefined
  const index = Number(env.COLORFGBG?.split(';').at(-1))
  const lightHint = [7, 10, 11, 14, 15].includes(index) || (index >= 246 && index <= 255)
  const light = forced ? preference === 'light' : background
    ? 0.2126 * background[0] + 0.7152 * background[1] + 0.0722 * background[2] > 145
    : lightHint

  return {
    accent: light ? '#136b62' : '#74e0da',
    muted: light ? '#656565' : '#929292',
    sidebar: light ? '#eeeeee' : '#1c1c1c',
    inactiveSidebar: light ? '#dddddd' : '#121212',
    backdrop: background
      ? 'rgb(' + background.map(channel => Math.round(channel * (light ? 0.90 : 0.72))).join(',') + ')'
      : undefined
  }
}
