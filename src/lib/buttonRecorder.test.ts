import { beforeEach, describe, expect, it } from 'vitest'
import {
  UNPICKED_SECRET,
  buildRecordedSteps,
  hasUnpickedSecret,
  isRecording,
  lastScreenLine,
  promptToPattern,
  recordKeystrokes,
  recordOutput,
  startRecording,
  stopRecording,
  suggestButtonName,
} from './buttonRecorder'

const S = 'rec-session'
const type = (text: string) => {
  for (const char of text) recordKeystrokes(S, char)
}

beforeEach(() => {
  stopRecording(S)
})

describe('recording', () => {
  it('does nothing when not recording', () => {
    recordOutput(S, 'router# ')
    type('show run\r')
    expect(isRecording(S)).toBe(false)
    expect(stopRecording(S)).toEqual([])
  })

  it('pairs each typed line with the prompt it was typed at', () => {
    startRecording(S, 'Welcome\r\nrouter1# ')
    type('terminal length 0\r')
    recordOutput(S, 'terminal length 0\r\nrouter1# ')
    type('show version\r')
    const entries = stopRecording(S)
    expect(entries.map((e) => [e.prompt, e.line])).toEqual([
      ['router1#', 'terminal length 0'],
      ['router1#', 'show version'],
    ])
  })

  it('takes the prompt before the echo, not after', () => {
    startRecording(S, 'Username: ')
    recordKeystrokes(S, 'a')
    recordOutput(S, 'a') // the far end echoes
    type('dmin\r')
    expect(stopRecording(S)[0]).toMatchObject({ prompt: 'Username:', line: 'admin' })
  })

  it('handles backspace, Ctrl+U and a pasted CRLF', () => {
    startRecording(S, '$ ')
    type('lx')
    recordKeystrokes(S, '\x7f')
    type('s -l')
    recordKeystrokes(S, '\r\n')
    type('junk')
    recordKeystrokes(S, '\x15')
    type('pwd\r')
    expect(stopRecording(S).map((e) => e.line)).toEqual(['ls -l', 'pwd'])
  })

  it('flags lines changed by history recall or tab completion', () => {
    startRecording(S, '$ ')
    recordKeystrokes(S, '\x1b[A')
    recordKeystrokes(S, '\r')
    type('cd /e\t\r')
    const [recall, tab] = stopRecording(S)
    expect(recall.edited).toBe(true)
    expect(tab.edited).toBe(true)
  })

  it('strips colour codes from the prompt', () => {
    expect(lastScreenLine('\x1b[01;32muser@host\x1b[00m:\x1b[01;34m~\x1b[00m$ ')).toBe('user@host:~$')
  })
})

describe('passwords', () => {
  it('never records what is typed at a password prompt', () => {
    startRecording(S, '$ ')
    type('sudo -i\r')
    recordOutput(S, 'sudo -i\r\n[sudo] password for nathan: ')
    type('hunter2\r')
    const entries = stopRecording(S)
    expect(entries[1]).toEqual({ prompt: '[sudo] password for nathan:', line: '', secret: true, edited: false })
    expect(JSON.stringify(entries)).not.toContain('hunter2')
  })

  it('turns the secret into a placeholder that blocks saving', () => {
    startRecording(S, 'Password: ')
    type('s3cret!\r')
    const steps = buildRecordedSteps(stopRecording(S))
    expect(JSON.stringify(steps)).not.toContain('s3cret')
    expect(steps[1].text).toBe(UNPICKED_SECRET)
    expect(hasUnpickedSecret(steps)).toBe(true)
    steps[1].text = '{{secret:ROUTER_ENABLE}}'
    expect(hasUnpickedSecret(steps)).toBe(false)
  })
})

describe('steps', () => {
  it('keeps only the terminator of shell and device prompts', () => {
    expect(promptToPattern('user@host:~/src$')).toBe('\\$\\s*$')
    expect(promptToPattern('router1(config)#')).toBe('#\\s*$')
    expect(promptToPattern('C:\\Users\\x>')).toBe('>\\s*$')
  })

  it('keeps the word of a question prompt', () => {
    expect(promptToPattern('Username:')).toBe('Username:\\s*$')
    expect(promptToPattern('Are you sure? Continue?')).toBe('Continue\\?\\s*$')
    expect(promptToPattern('[sudo] password for nathan:')).toBe('nathan:\\s*$')
  })

  it('patterns compile and match their own prompt', () => {
    for (const prompt of ['user@host:~$ ', 'Username: ', 'Proceed with reload? [confirm]', 'x.y*z']) {
      expect(new RegExp(promptToPattern(lastScreenLine(prompt))).test(prompt)).toBe(true)
    }
  })

  it('builds expect then send for each line, skipping an empty first prompt', () => {
    startRecording(S, '')
    type('enable\r')
    recordOutput(S, 'enable\r\nrouter1# ')
    type('show clock\r')
    const steps = buildRecordedSteps(stopRecording(S))
    expect(steps.map((s) => [s.type, s.pattern ?? s.text])).toEqual([
      ['send', 'enable'],
      ['expect', '#\\s*$'],
      ['send', 'show clock'],
    ])
    expect(steps.filter((s) => s.type === 'send').every((s) => s.appendEnter)).toBe(true)
  })

  it('suggests a name from the first command', () => {
    expect(suggestButtonName([{ prompt: '$', line: 'show ip int brief', secret: false, edited: false }])).toBe(
      'Recorded: show ip int brief'
    )
    expect(suggestButtonName([])).toBe('Recorded button')
  })
})
