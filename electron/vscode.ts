import { spawn } from 'child_process'
import { existsSync } from 'fs'
import { homedir } from 'os'
import { delimiter, join } from 'path'

/**
 * Finds VS Code's own program. On Windows `code` is a batch file, which can
 * only be started through a shell; the executable beside it takes the same
 * arguments without one, so a file name can never be read as a command.
 */
export function findVsCode(
  env: NodeJS.ProcessEnv = process.env,
  platform = process.platform,
  exists: (path: string) => boolean = existsSync
): string | null {
  const candidates: string[] = []
  const folders = (env.PATH ?? env.Path ?? '').split(delimiter).filter(Boolean)

  if (platform === 'win32') {
    for (const folder of folders) {
      if (exists(join(folder, 'code.cmd'))) candidates.push(join(folder, '..', 'Code.exe'))
    }
    for (const base of [env.LOCALAPPDATA && join(env.LOCALAPPDATA, 'Programs'), env.ProgramFiles]) {
      if (base) candidates.push(join(base, 'Microsoft VS Code', 'Code.exe'))
    }
  } else {
    candidates.push(...folders.map((folder) => join(folder, 'code')))
    if (platform === 'darwin') {
      const inside = 'Visual Studio Code.app/Contents/Resources/app/bin/code'
      candidates.push(join('/Applications', inside), join(homedir(), 'Applications', inside))
    }
    candidates.push('/usr/bin/code', '/snap/bin/code', '/usr/local/bin/code')
  }
  return candidates.find((path) => exists(path)) ?? null
}

/** Starts VS Code and leaves it running on its own. */
export function openVsCode(args: string[]): Promise<void> {
  const program = findVsCode()
  if (!program) {
    return Promise.reject(
      new Error('VS Code was not found on this computer. Install it, then try again.')
    )
  }
  return new Promise((resolve, reject) => {
    const env = { ...process.env }
    // Set in some development setups, and it would turn VS Code into plain Node.
    delete env.ELECTRON_RUN_AS_NODE
    const child = spawn(program, args, { detached: true, stdio: 'ignore', env, shell: false })
    child.once('error', reject)
    child.once('spawn', () => {
      child.unref()
      resolve()
    })
  })
}
