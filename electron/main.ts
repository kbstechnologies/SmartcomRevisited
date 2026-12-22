import { app, BrowserWindow, Menu, Notification, powerMonitor, ipcMain, shell, dialog, clipboard } from 'electron'
import { basename, join } from 'path'
import { homedir, hostname } from 'os'
import { writeFileSync, readFileSync, mkdirSync, statSync, renameSync } from 'fs'
import { stat } from 'fs/promises'
import { keytar, getKeychainManager } from './keychain'
import { DatabaseManager } from './database'
import { ENTER, SSHManager, buildScriptCommand, isFinal, type RunningMacro } from './ssh-manager'
import { detectLocalShells } from './local-shells'
import { listLibrary, readScript } from './script-library'
import {
  ensureGlobalsFile,
  globalsFilePath,
  loadGlobals,
  readGlobalsText,
  writeGlobalsText,
} from './global-variables'
import {
  generateKeyPair,
  installPublicKeyOnClient,
  installPublicKeyViaPassword,
  publicKeyFromPrivate,
  writePrivateKeyFile,
} from './key-manager'
import { importInstructions, toSecureCrtCsv } from '../src/shared/securecrt'
import { defaultSessionPaths } from '../src/shared/securecrt-import'
import { readSecureCrtStore } from './securecrt-store'
import type { IpcRequest, IpcResponse } from '../src/shared/ipc'
import { IpcRequestSchema } from '../src/shared/ipc'
import type { AuditLog, Settings } from '../src/shared/types'
import {
  ButtonSetBundleSchema,
  ConnectionBundleSchema,
  ProfileSchema,
  interpolate,
} from '../src/shared/types'
import { APP_NAME, REPOSITORY_URL, VAULT_SERVICE } from '../src/shared/constants'
import { singleSecretRef } from '../src/shared/secret-refs'
import { resolveProfileVars } from '../src/shared/profile-vars'
import { UpdateService, packageKind } from './updater'
import { migrateLegacyUserData } from './migrate-legacy-data'
import { WindowManager } from './window-manager'
import { buildEditMenuTemplate } from './edit-context-menu'
import { resolveShippedButtonSetsDir, seedShippedButtonSets } from './shipped-button-sets'
import { Assistant } from './ai/assistant'
import { listOllamaModels } from './ai/providers'
import { AiSettingsSchema, type AiSettings } from '../src/shared/ai'
import { TldrService, type TldrStatusEvent } from './tldr/tldr-service'
import { DEFAULT_UPDATE_INTERVAL_DAYS } from './tldr/tldr-store'
import { decideTldrRun } from '../src/shared/tldr-run'
import { isTldrPlatform } from '../src/shared/tldr'
import { CloudService } from './cloud/cloud-service'
import { SyncService } from './cloud/sync-service'
import { LocalRunner } from './local-run'
import { HostKeyStore, type HostKeyCheck } from './host-keys'
import { AuthPrompts } from './auth-prompts'
import { ConnectionPool, SignInBlockedError } from './connection-pool'
import { FileService } from './files/file-service'
import { openVsCode } from './vscode'
import { Operations } from './operations'
import { ApiAccess } from './api/api-access'
import { AppLock } from './app-lock'
import { Tunnels } from './tunnels'
import { VsCodeRemote } from './vscode-remote'
import { redact } from '../src/shared/redact'
import { ProductionGuard } from './production-guard'
import { probeDirect } from './monitor/monitor-service'
import { FolderSyncSchema, type FolderSync, type SideRef } from '../src/shared/files'
import { importSshConfig, readSshConfig } from './ssh-config'
import { createAwsApi } from './aws/aws-api'
import { importInstances } from './aws/aws-import'
import { AwsService } from './aws/aws-service'
import { AwsSso, createOidcApi } from './aws/aws-sso'
import { planUpload } from './sftp/local-tree'
import { makeLocalDirectories, planDownload } from './sftp/remote-tree'
import { VaultService } from './cloud/vault-service'
import { syncPasswords, type PasswordSyncResult } from './cloud/password-sync'
import { SftpService } from './sftp/sftp-service'
import { PasswordStore } from './password-store'
import { randomUUID } from 'crypto'
import { formatSftpBytes, type SftpQueueState } from '../src/shared/sftp'
import {
  QUICK_ID_PREFIX,
  QuickConnectSchema,
  formatQuickTarget,
  isQuickProfileId,
} from '../src/shared/quick-connect'
import {
  CloudSettingsSchema,
  CLOUD_DEFAULT_BASE_URL,
  isMfaChallenge,
  type CloudState,
  type SyncStatus,
} from '../src/shared/cloud'

/** Must match `server.port` in the vite configs. */
const DEFAULT_DEV_SERVER_URL = 'http://127.0.0.1:5273'

/** Vault account names for a managed key's secrets. */
const keyVaultAccount = (id: string) => `key:${id}:private`
const keyPassphraseAccount = (id: string) => `key:${id}:passphrase`

/** AI provider keys share the same OS-encrypted vault as the SSH secrets. */
const aiKeyAccount = (provider: string) => `ai:${provider}:key`

// Squirrel only exists in Windows installer builds; absence is not an error.
try {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  if (require('electron-squirrel-startup')) {
    app.quit()
  }
} catch {
  /* not a Squirrel install */
}

class SmartcomRevisitedApp {
  private mainWindow: BrowserWindow | null = null
  private db!: DatabaseManager
  private sshManager!: SSHManager
  /** Password manager: named secrets used by reference, `{{secret:NAME}}`. */
  private passwords!: PasswordStore
  /** SmartCom Cloud vault (1.8.3): per-user, client-side encrypted password sync. */
  private vault!: VaultService
  private lastPasswordSync: { at: string; result?: PasswordSyncResult; error?: string } | null = null
  private passwordSyncRunning: Promise<PasswordSyncResult> | null = null
  private windows!: WindowManager
  private assistant!: Assistant
  private tldr!: TldrService
  private cloud!: CloudService
  private sftp!: SftpService
  private sync!: SyncService
  private syncTimer: NodeJS.Timeout | null = null
  private updates!: UpdateService
  private hostKeys!: HostKeyStore
  private authPrompts!: AuthPrompts
  private pool!: ConnectionPool
  private files!: FileService
  private operations!: Operations
  private guard!: ProductionGuard
  private api!: ApiAccess
  private lock!: AppLock
  private lockReady: Promise<void> = Promise.resolve()
  private tunnels!: Tunnels
  private vscode!: VsCodeRemote
  private aws!: AwsService
  /** Host key questions are put one at a time, however many hosts are opening. */
  private hostKeyQuestions: Promise<unknown> = Promise.resolve()
  private userMachine: string
  /** Set once the operator has agreed to quit with macros still running. */
  private quitConfirmed = false

  constructor() {
    this.userMachine = `${process.env.USER || process.env.USERNAME || 'user'}@${hostname()}`
    this.setupEventHandlers()
  }

  /**
   * Database and vault both need `app.getPath('userData')`, which is only
   * valid once the app is ready.
   */
  private initServices() {
    // Must run before the database is opened: renaming the product moved the
    // userData directory, and this brings the previous one's contents across.
    const migration = migrateLegacyUserData()
    if (migration.migrated) {
      console.log('Migrated data from the previous app name:')
      migration.details.forEach((line) => console.log(`  ${line}`))
    }

    this.windows = new WindowManager({
      preloadPath: join(__dirname, 'preload.js'),
      devServerUrl: this.resolveDevServerUrl(),
      indexPath: join(__dirname, '../dist/index.html'),
    })

    this.db = new DatabaseManager()

    // First run: import the button library that ships in resources/ButtonSets.
    try {
      const seed = seedShippedButtonSets(
        this.db,
        resolveShippedButtonSetsDir({
          isPackaged: app.isPackaged,
          resourcesPath: process.resourcesPath,
          appPath: app.getAppPath(),
        })
      )
      if (seed.seeded) console.log(`Seeded ${seed.sets} shipped button sets (${seed.macros} buttons) from ${seed.files.length} bundles`)
      seed.errors.forEach((e) => console.warn(`Shipped button set ${e.file} skipped: ${e.error}`))
    } catch (error) {
      console.error('Seeding shipped button sets failed:', error)
    }

    const settings = this.db.getAllSettings()
    const logDirectory = settings.sessionLogDir || join(app.getPath('userData'), 'session-logs')

    this.sshManager = new SSHManager(logDirectory)
    // Approvals for "Run local program" steps belong to this computer only:
    // a file in userData, never the database (which syncs) or an export.
    this.sshManager.setLocalRunner(
      new LocalRunner(join(app.getPath('userData'), 'local-program-approvals.json'))
    )
    this.hostKeys = new HostKeyStore(
      join(app.getPath('userData'), 'host-keys.json'),
      join(homedir(), '.ssh', 'known_hosts')
    )
    this.sshManager.setHostKeys(this.hostKeys, (check) => this.askAboutHostKey(check))
    this.sshManager.setAutoReconnect(() => this.db.getAllSettings().autoReconnect ?? true)
    this.sshManager.setKeepalive(() => {
      const { enableKeepalive, keepaliveInterval } = this.db.getAllSettings()
      return enableKeepalive === false ? 0 : (keepaliveInterval ?? 30) * 1000
    })
    this.setupSignIn()
    this.sshManager.configureLogging({
      directory: logDirectory,
      format: settings.sessionLogFormat ?? 'plain',
    })

    // Lets `callMacro` / `callSet` steps resolve their targets.
    this.sshManager.setMacroResolver({
      getMacro: (id) => this.db.getMacro(id),
      listMacrosInSet: (setId) => this.db.listMacrosInSet(setId),
    })

    // Scripts are read from the library folder at send time, so a script edited
    // outside the app ships as edited — no re-import step.
    this.sshManager.setScriptProvider(async (relativePath) => {
      const root = this.scriptLibraryRoot()
      const script = await readScript(root, relativePath)
      return { content: script.content, name: relativePath.split('/').pop() || 'script' }
    })

    // Global variables are read from the file per run, not cached here, so a
    // value edited in another editor is live on the next button press.
    this.sshManager.setGlobalVariableProvider(() => loadGlobals(this.globalsPath()).values)

    // Read per run rather than captured once, so changing the folder in
    // Settings takes effect on the next button press.
    this.sshManager.setTransferDirProvider(() => this.transferRoot())

    // Password manager. Values live in the OS keystore beside every other
    // secret; the renderer only ever lists names. Read at send/connect time.
    this.passwords = new PasswordStore(
      join(app.getPath('userData'), 'passwords.json'),
      keytar,
      VAULT_SERVICE
    )
    this.sshManager.setSecretValueProvider((names) => this.passwords.values(names))

    this.sshManager.setPrivateKeyProvider(async (keyId) => {
      const privateKey = await keytar.getPassword(VAULT_SERVICE, keyVaultAccount(keyId))
      if (!privateKey) return null
      const passphrase = await keytar.getPassword(VAULT_SERVICE, keyPassphraseAccount(keyId))
      return { privateKey, passphrase: passphrase ?? undefined }
    })

    this.sshManager.on('session-status', (sessionId: string, status: string, error?: string) => {
      this.windows.broadcast('session-status-changed', { sessionId, status, error })
    })

    this.sshManager.on('session-data', (sessionId: string, data: string) => {
      this.windows.broadcast('session-data', { sessionId, data })
    })

    this.sshManager.on('session-log-changed', (sessionId: string, logPath: string | null) => {
      this.windows.broadcast('session-log-changed', { sessionId, logPath })
    })

    this.sshManager.on('macro-progress', (sessionId: string, progress: unknown) => {
      this.windows.broadcast('macro-progress', { sessionId, progress })
    })

    // Every window needs this, not just the one that pressed the button: the
    // busy indicator and the close warning have to be right in a pop-out too.
    this.sshManager.on('macro-running-changed', (running: RunningMacro[]) => {
      this.windows.broadcast('macro-running-changed', { running })
    })

    this.sshManager.on('macro-form-request', (sessionId: string, payload: unknown) => {
      this.windows.broadcast('macro-form-request', { sessionId, ...(payload as object) })
    })

    this.sshManager.on('macro-confirm-request', (sessionId: string, payload: unknown) => {
      this.windows.broadcast('macro-confirm-request', { sessionId, ...(payload as object) })
    })

    this.sshManager.on('session-title-changed', (sessionId: string, title: string | null) => {
      this.windows.broadcast('session-title-changed', { sessionId, title })
    })

    this.sshManager.on('session-ready', (sessionId: string) => {
      void this.runStartupMacro(sessionId)
    })

    this.updates = new UpdateService((status) => this.windows.broadcast('update-status', status))

    this.setupAssistant()
    this.setupTldr()
    this.setupCloud()
    this.setupSftp()
    this.setupFiles()
    this.setupOperations()
    this.setupAccess()
  }

  /**
   * The SFTP explorer's queue and its record of open panes.
   *
   * In the main process because a transfer outlives the panel that started it:
   * the explorer can be popped out to another monitor, switched away from or
   * closed while a download runs, and every window has to see the same queue.
   */
  private setupSftp() {
    this.sftp = new SftpService({
      download: (sessionId, remotePath, localPath, onProgress, shouldCancel) =>
        this.sshManager.downloadFile(sessionId, remotePath, localPath, onProgress, {
          // The operator queued this, so a macro cancelled earlier on the same
          // session must not take it down with it.
          honourMacroCancel: false,
          shouldCancel,
        }),
      upload: (sessionId, localPath, remotePath, onProgress, shouldCancel) =>
        this.sshManager.uploadFile(sessionId, localPath, remotePath, onProgress, {
          honourMacroCancel: false,
          shouldCancel,
        }),
      profileName: (sessionId) =>
        this.sshManager.getSession(sessionId)?.profile.name ?? 'Unknown host',
      log: (event, detail) => console.log(`[sftp] ${event}`, detail ?? ''),
    })

    this.sftp.on('queue-changed', (state: SftpQueueState) => {
      this.windows.broadcast('sftp-queue-changed', state)
    })

    this.sftp.on('panes-changed', (sessionIds: string[]) => {
      this.windows.broadcast('sftp-panes-changed', { sessionIds })
    })
  }

  /**
   * Brings up the optional SmartCom Cloud account.
   *
   * Constructed unconditionally so the IPC handlers always have something to
   * talk to, but it makes no request unless the feature is on — `initialize()`
   * returns immediately when it is off, and every method refuses without
   * touching the network. A build that nobody enables never contacts a
   * SmartCom server.
   *
   * `initialize()` only reads the OS keystore, so an install that opens on a
   * train still shows "signed in" rather than announcing a sign-out it has no
   * evidence for.
   */
  private setupCloud() {
    this.cloud = new CloudService({
      getSettings: () => this.cloudSettings(),
      // Not in SettingsSchema on purpose: the settings form round-trips every
      // field it holds, and a stale form saving a blank id would hand this
      // machine a new identity and burn a slot in the account's device limit.
      getDeviceId: () => (this.db.getSetting('cloudDeviceId' as never) as string | null) || null,
      setDeviceId: (deviceId) => this.db.setSetting('cloudDeviceId' as never, deviceId),
      appVersion: app.getVersion(),
      platform: process.platform,
      defaultDeviceName: hostname(),
      log: (event, detail) => console.log(`[cloud] ${event}`, detail ?? ''),
    })

    this.cloud.on('status', (state: CloudState) => {
      this.windows.broadcast('cloud-status', state)
    })

    // Sync is layered on top and is a separate decision from having an
    // account: signing in for the device list and billing does not imply that
    // this machine's connections should leave it.
    this.sync = new SyncService({
      post: (path, body) => this.cloud.postWithStatus(path, body),
      canReach: () => this.cloud.canReachServer(),
      isEnabled: () =>
        this.cloudSettings().enabled && this.db.getAllSettings().cloudSyncEnabled === true,
      getWorkspaceId: () => (this.db.getSetting('cloudWorkspaceId' as never) as string) || null,
      setWorkspace: (id, name) => {
        this.db.setSetting('cloudWorkspaceId' as never, id)
        this.db.setSetting('cloudWorkspaceName' as never, name)
      },
      // Blank rather than deleted: the settings table has no delete, and a
      // blank reads as null through the getter above.
      forgetWorkspace: () => {
        this.db.setSetting('cloudWorkspaceId' as never, '')
        this.db.setSetting('cloudWorkspaceName' as never, '')
      },
      // A connection's password lives in the keychain, not the row, so it
      // never syncs. A password that is only a password-manager reference,
      // {{secret:NAME}}, names an entry and holds no secret, so it travels as
      // `passwordRef`; the entry itself syncs encrypted through the vault. A
      // real password never leaves this computer.
      listLocalChanges: async (limit) => {
        const changes = this.db.listLocalChanges(limit)
        for (const change of changes) {
          if (change.type !== 'profile' || !change.payload) continue
          const stored = await keytar.getPassword(VAULT_SERVICE, `${change.objectId}:password`)
          if (singleSecretRef(stored)) change.payload = { ...change.payload, passwordRef: stored!.trim() }
        }
        return changes
      },
      countLocalChanges: () => this.db.countLocalChanges(),
      markSynced: (entries) => this.db.markSynced(entries),
      applyRemoteChange: async (change) => {
        this.db.applyRemoteChange(change)
        const ref = change.type === 'profile' ? change.payload?.passwordRef : undefined
        // Only a bare reference is written, so a payload cannot plant a real
        // password; a missing one leaves whatever this computer already has.
        if (typeof ref === 'string' && singleSecretRef(ref) && this.db.getProfile(change.objectId)) {
          await keytar.setPassword(VAULT_SERVICE, `${change.objectId}:password`, ref.trim())
        }
      },
      getCursor: (workspaceId) => this.db.getSyncCursor(workspaceId),
      setCursor: (workspaceId, cursor) => this.db.setSyncCursor(workspaceId, cursor),
      getLastSyncAt: (workspaceId) => this.db.getLastSyncAt(workspaceId),
      log: (event, detail) => console.log(`[sync] ${event}`, detail ?? ''),
    })

    this.sync.on('status', (status: SyncStatus) => {
      this.windows.broadcast('cloud-sync-status', status)
    })

    this.sync.on('applied', (count: number) => {
      this.windows.broadcast('cloud-sync-applied', { count })
    })

    this.vault = new VaultService({
      request: (method, path, body) => this.cloud.requestJson(method, path, body),
      log: (event, detail) => console.log(`[vault] ${event}`, detail ?? ''),
    })

    void this.cloud.initialize().catch((error) => {
      console.error('[cloud] initialize failed', error)
    })

    this.scheduleSync()
  }

  // ---------------------------------------------------- password cloud sync

  private passwordSyncStatePath() {
    return join(app.getPath('userData'), 'passwords-sync.json')
  }

  private readSyncedPasswordNames(): string[] {
    try {
      const parsed = JSON.parse(readFileSync(this.passwordSyncStatePath(), 'utf8'))
      return Array.isArray(parsed?.synced) ? parsed.synced.filter((n: unknown) => typeof n === 'string') : []
    } catch {
      return []
    }
  }

  /** What the password manager's Cloud panel draws. Never a value. */
  private async passwordCloudStatus() {
    const cloud = this.cloud.getState()
    const vault = this.vault.getStatus()
    let recovery = null
    if (vault.unlocked) {
      try {
        recovery = await this.vault.recoveryStatus()
      } catch {
        recovery = null
      }
    }
    return { cloud, vault, recovery, lastSync: this.lastPasswordSync }
  }

  /**
   * Syncs password-manager entries through the unlocked vault. Single-flight:
   * a save during a sync waits for it rather than racing it.
   */
  private async syncPasswordsNow(): Promise<PasswordSyncResult> {
    if (this.passwordSyncRunning) return this.passwordSyncRunning
    if (!this.vault.isUnlocked()) throw new Error('Unlock the cloud vault to sync passwords.')

    this.passwordSyncRunning = (async () => {
      try {
        await this.vault.reload()
        const result = await syncPasswords({
          listLocal: () => this.passwords.list(),
          localValue: async (name) => (await this.passwords.values([name]))[name] ?? null,
          importLocal: async (entry, password) => {
            await this.passwords.importEntry(entry, password)
          },
          removeLocal: async (name) => {
            await this.passwords.remove(name)
          },
          listRemote: () => this.vault.listAllItems(),
          readRemote: (itemId) => this.vault.read(itemId),
          putRemote: (itemId, label, payload) => this.vault.put(itemId, label, payload),
          removeRemote: (itemId) => this.vault.remove(itemId),
          getSyncedNames: () => this.readSyncedPasswordNames(),
          setSyncedNames: (names) => {
            const path = this.passwordSyncStatePath()
            writeFileSync(`${path}.tmp`, JSON.stringify({ synced: names }, null, 2), { mode: 0o600 })
            renameSync(`${path}.tmp`, path)
          },
        })
        this.lastPasswordSync = { at: new Date().toISOString(), result }
        return result
      } catch (error) {
        this.lastPasswordSync = {
          at: new Date().toISOString(),
          error: error instanceof Error ? error.message : String(error),
        }
        throw error
      } finally {
        this.passwordSyncRunning = null
      }
    })()

    return this.passwordSyncRunning
  }

  /** After a local save/delete: push it if the vault is open; never fail the save. */
  private syncPasswordsSoon() {
    if (!this.vault?.isUnlocked()) return
    void this.syncPasswordsNow().catch((error) => console.error('[vault] password sync failed', error))
  }

  /**
   * The background sync timer.
   *
   * Deliberately unhurried, and started well after the window is up. Sync is a
   * convenience layered on a terminal: it must never compete with a connection
   * being opened, and an interval short enough to feel "live" would be an
   * interval that wakes a laptop's radio every minute for no benefit.
   */
  private scheduleSync() {
    if (this.syncTimer) clearInterval(this.syncTimer)

    const minutes = this.db.getAllSettings().cloudSyncIntervalMinutes ?? 15
    if (minutes <= 0) return

    this.syncTimer = setInterval(
      () => {
        void this.sync.syncNow()
      },
      minutes * 60_000
    )

    // A first pass once the app has settled, so a machine that was off while
    // another was edited catches up without anybody pressing anything.
    setTimeout(() => void this.sync.syncNow(), 20_000)
  }

  /** The three user-facing settings, normalised into what the service wants. */
  private cloudSettings() {
    const settings = this.db.getAllSettings()

    return CloudSettingsSchema.parse({
      enabled: settings.cloudEnabled ?? false,
      baseUrl: settings.cloudBaseUrl?.trim() || CLOUD_DEFAULT_BASE_URL,
      deviceName: settings.cloudDeviceName ?? '',
    })
  }

  /**
   * Brings up the tldr documentation service.
   *
   * Constructed here but never awaited: `ensureCache` is fired well after the
   * window is up, and its failures are swallowed on purpose. Documentation is
   * a convenience layered on a terminal — no part of this may delay start-up,
   * and no part of it may stop the app if the network is absent, filtered or
   * pointed at an internal mirror that has never heard of GitHub.
   */
  private setupTldr() {
    this.tldr = new TldrService({
      cacheDir: join(app.getPath('userData'), 'tldr'),
      log: (event, detail) => console.log(`[tldr] ${event}`, detail ?? ''),
    })

    this.tldr.on('status', (event: TldrStatusEvent) => {
      this.windows.broadcast('tldr-status', event)
    })

    // Well behind the update check, and behind the first paint: a cold start
    // that has to fetch three megabytes should do it while the operator is
    // already connecting to something.
    setTimeout(() => {
      const settings = this.db.getAllSettings()
      if (settings.tldrEnabled === false) return
      void this.tldr.ensureCache({
        // A missing cache is still fetched with auto-update off; the setting
        // governs *refreshing* a dataset that already works, not having one.
        // An interval no cache can reach expresses that without a second flag.
        intervalDays:
          settings.tldrAutoUpdate === false
            ? Number.MAX_SAFE_INTEGER
            : (settings.tldrUpdateIntervalDays ?? DEFAULT_UPDATE_INTERVAL_DAYS),
        force: false,
      })
    }, 12_000)
  }

  /**
   * Looks for a new release shortly after start-up, once the window is up and
   * the user is not waiting on anything. Silent by design: the result appears
   * in About and the status bar rather than in a modal. Off when the user has
   * turned automatic checks off.
   */
  private scheduleUpdateCheck() {
    const settings = this.db.getAllSettings()
    if (settings.autoUpdateCheck === false) return
    if (packageKind() === 'dev') return

    setTimeout(() => {
      void this.updates.check({ download: settings.autoUpdateDownload !== false })
    }, 8_000)
  }

  /**
   * Wires the assistant to the live session state so its answers are grounded
   * in this box rather than in general knowledge about the platform.
   */
  private setupAssistant() {
    this.assistant = new Assistant()

    this.assistant.setContextProvider((sessionId) => {
      const session = this.sshManager.getSession(sessionId)
      if (!session) return null

      const macroSets = this.db.listMacroSets()

      return {
        profile: session.profile,
        recentOutput: this.sshManager.getTranscript(sessionId),
        // Commands that already succeeded here are stronger evidence of the
        // platform than anything the model recalls about the vendor.
        recentCommands: this.db
          .queryLogs({ profileId: session.profile.id, result: 'success' })
          .flatMap((entry) => entry.commands)
          .filter(Boolean),
        availableButtons: this.db.listMacros().map((macro) => ({
          set: macroSets.find((set) => set.id === macro.setId)?.name ?? '?',
          name: macro.name,
          description: macro.description,
        })),
      }
    })

    this.assistant.on('stream', (event: unknown) => {
      this.windows.broadcast('ai-stream', event)
    })
  }

  /** Configured script library folder, or '' when the user has not set one. */
  private scriptLibraryRoot(): string {
    return (this.db.getAllSettings().scriptLibraryDir as string) || ''
  }

  /**
   * Folder that `upload` and `download` steps are confined to.
   *
   * Unlike the script library this always resolves to something: a transfer
   * button that failed because no folder was configured would be a poor first
   * experience, and the default sits in the app's own data directory where
   * nothing sensitive lives. The confinement is the security property — see
   * file-transfer.ts — so it must never fall back to "anywhere".
   */
  private transferRoot(): string {
    const configured = (this.db.getAllSettings().transferDir as string) || ''
    const root = configured || join(app.getPath('userData'), 'transfers')
    mkdirSync(root, { recursive: true })
    return root
  }

  /**
   * The global variables file. It lives in userData beside the database rather
   * than in the install directory so it survives an upgrade and is the user's
   * to edit, back up or keep in sync themselves.
   */
  private globalsPath(): string {
    return globalsFilePath(app.getPath('userData'))
  }

  private aiSettings(): AiSettings {
    const stored = this.db.getSetting('assistant' as never)
    return AiSettingsSchema.parse(stored ?? {})
  }

  /** Sign-in questions, AWS, and the routes that need them. */
  private setupSignIn() {
    this.authPrompts = new AuthPrompts((question) => {
      this.mainWindow?.webContents.send('auth-question', question)
      if (question) this.mainWindow?.show()
    })
    this.sshManager.setAuthPrompt(this.authPrompts.ask)

    const secrets = this.vaultSecrets
    const awsDir = join(homedir(), '.aws')
    this.aws = new AwsService({
      api: createAwsApi(),
      sso: new AwsSso({
        secrets,
        oidc: createOidcApi,
        openBrowser: (url) => shell.openExternal(url),
        onPrompt: (prompt) => this.mainWindow?.webContents.send('aws-sign-in', prompt),
        cliCacheDir: join(awsDir, 'sso', 'cache'),
      }),
      secrets,
      storePath: join(app.getPath('userData'), 'aws-profiles.json'),
      awsDir,
      askMfa: async (serial, profile) => {
        const answers = await this.authPrompts.ask({
          title: `AWS MFA code for ${profile}`,
          message: serial,
          prompts: [{ label: 'Six-digit code', secret: false }],
        })
        return answers?.[0] ?? null
      },
    })

    this.sshManager.setRoutes({
      getProfile: (id) => this.db.getProfile(id),
      openSsm: (route, port, options) => this.aws.openChannel({ ...route, port }, options),
    })
  }

  /** Background connections, and the file work that uses them. */
  private setupFiles() {
    this.pool = new ConnectionPool({
      getProfile: (id) => this.db.getProfile(id),
      open: (profile, options) => this.sshManager.openClient(profile, options),
      live: (profile) => this.sshManager.liveClient(profile),
      isFinal,
      onConnected: (id) => this.operations.monitor.noteConnected(id),
    })

    const profileOf = (ref: SideRef) =>
      ref.kind === 'session'
        ? this.sshManager.getSession(ref.sessionId)?.profile
        : ref.kind === 'profile'
          ? this.db.getProfile(ref.profileId)
          : undefined

    this.files = new FileService({
      withClient: async (ref, options, work) => {
        if (ref.kind === 'profile') return this.pool.use(ref.profileId, options, work)
        const session = this.sshManager.getSession(ref.sessionId)
        if (session?.status !== 'connected' || !session.client) {
          throw new Error('That session is not connected')
        }
        if (session.profile.transport !== 'ssh') throw new Error('Files need an SSH connection')
        return work(session.client)
      },
      describe: (ref) => {
        const profile = profileOf(ref)
        return {
          label: ref.kind === 'local' ? 'this computer' : (profile?.name ?? 'the server'),
          production: profile?.details.environment === 'production',
          profileId: profile?.id,
        }
      },
      confirm: (question) => this.confirmAction(question),
      audit: ({ ref, action, commands, error }) => {
        const profile = profileOf(ref)
        this.logAudit({
          userMachine: this.userMachine,
          sessionId: ref.kind === 'session' ? ref.sessionId : 'files',
          profileId: profile?.id,
          profileLabel: profile?.name ?? 'This computer',
          macroName: action,
          commands,
          result: error ? 'error' : 'success',
          stderrSnippet: error,
        })
      },
      announce: (jobs) => this.windows.broadcast('file-jobs-changed', jobs),
      onEditStatus: (status) => this.windows.broadcast('file-edit-status', status),
      openExternally: (path) => openVsCode([path]),
      tempDir: join(app.getPath('userData'), 'remote-edit'),
    })
  }

  /** Asks before a change. Doing nothing is the default answer. */
  private async confirmAction(
    question: { message: string; detail: string; action: string },
    signal?: AbortSignal
  ) {
    const options = {
      signal,
      type: 'warning' as const,
      message: question.message,
      detail: question.detail,
      buttons: [question.action, 'Cancel'],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
    }
    const { response } = this.mainWindow
      ? await dialog.showMessageBox(this.mainWindow, options)
      : await dialog.showMessageBox(options)
    return response === 0
  }

  private auditAction(entry: {
    profileId?: string
    source?: string
    action: string
    commands: string[]
    error?: string
    output?: string
  }) {
    const { profileId, source, action, commands, error, output } = entry
    const profile = profileId ? this.db.getProfile(profileId) : null
    this.logAudit({
      userMachine: this.userMachine,
      sessionId: source ?? 'services',
      profileId: profile ? profileId : undefined,
      profileLabel: profile?.name ?? profileId ?? 'SmartCOM',
      macroName: action,
      commands,
      result: error ? 'error' : 'success',
      stdoutSnippet: output?.slice(0, 2000),
      stderrSnippet: error?.slice(0, 2000),
    })
  }

  private setupOperations() {
    this.operations = new Operations({
      store: this.db.monitoring,
      automation: this.db.automation,
      history: this.db.sessionHistory,
      listGroups: () => this.db.listConnectionGroups(),
      sync: (id, options) => this.runSavedSync(id, options),
      pool: this.pool,
      getProfile: (id) => this.db.getProfile(id),
      listProfiles: () => this.db.listProfiles(),
      probe: async (profile) => {
        if ((profile.route?.kind ?? 'direct') === 'direct') return probeDirect(profile)
        const started = performance.now()
        const route = await this.sshManager.openRoute(profile, false)
        route.close()
        return performance.now() - started
      },
      isRefusal: (error) => isFinal(error) || error instanceof SignInBlockedError,
      confirm: (question) => this.confirmAction(question),
      audit: (entry) => this.auditAction(entry),
      broadcast: (channel, data) => this.windows.broadcast(channel as never, data),
      notify: (title, body) => {
        if (!Notification.isSupported()) return
        const notice = new Notification({ title, body })
        notice.on('click', () => this.mainWindow?.show())
        notice.show()
      },
      settings: {
        get: (key) => this.db.getSetting(key as never),
        set: (key, value) => this.db.setSetting(key as never, value),
      },
      secrets: this.vaultSecrets,
    })
    this.guard = new ProductionGuard(
      (sessionId) => {
        const profile = this.sshManager.getSession(sessionId)?.profile
        // The saved connection decides: it may have been marked since.
        const current = (profile?.id && this.db.getProfile(profile.id)) || profile
        return current?.details.environment === 'production'
          ? { sessionId, name: current.name }
          : null
      },
      (question) => this.confirmAction(question)
    )
    const history = this.db.sessionHistory
    this.sshManager.on('session-closed', (sessionId: string) => history.ended(sessionId))
    this.sshManager.on('session-log-changed', (sessionId: string, path: string | null) => {
      if (path) history.logged(sessionId, path)
    })
    this.sshManager.on('session-status', (sessionId: string, status: string, error?: string) => {
      if (status === 'disconnected' || status === 'error') history.ended(sessionId, error)
      if (status !== 'connected') return
      const profile = this.sshManager.getSession(sessionId)?.profile
      if (profile) {
        history.started(sessionId, {
          profileId: profile.id && this.db.getProfile(profile.id) ? profile.id : undefined,
          name: profile.name,
          address: profile.transport === 'ssh' ? `${profile.username}@${profile.host}` : profile.transport,
        })
        const log = this.sshManager.sessionLogPath(sessionId)
        if (log) history.logged(sessionId, log)
      }
      const id = profile?.id
      if (!id || !this.db.getProfile(id)) return
      this.pool.unblock(id)
      this.operations.monitor.noteConnected(id)
    })
    void this.operations.start()
  }

  /** The API, the lock, tunnels and VS Code: the ways in and out besides the windows. */
  private setupAccess() {
    const settings = {
      get: <T>(key: string) => this.db.getSetting(key as never) as T | null,
      set: (key: string, value: unknown) => this.db.setSetting(key as never, value),
    }
    this.lock = new AppLock({
      secrets: this.vaultSecrets,
      settings: { get: () => settings.get('appLock'), set: (value) => settings.set('appLock', value) },
      onChange: (state) => this.windows.broadcast('lock-changed', state),
    })
    this.tunnels = new Tunnels({
      read: () => settings.get('tunnels') ?? [],
      write: (tunnels) => settings.set('tunnels', tunnels),
      withClient: (id, work) => this.pool.use(id, { interactive: true }, work),
      onChange: () => this.windows.broadcast('tunnels-changed', null),
    })
    this.vscode = new VsCodeRemote({
      hostKeys: () => this.hostKeys.list(),
      openRoute: (profile) => this.sshManager.openRoute(profile, true),
      launch: openVsCode,
      confirm: (question) => this.confirmAction(question),
    })
    this.api = new ApiAccess({
      operations: this.operations,
      pool: this.pool,
      version: app.getVersion(),
      settings,
      listProfiles: () => this.db.listProfiles(),
      listGroups: () => this.db.listConnectionGroups(),
      sessions: () =>
        this.sshManager
          .listSessions()
          .map(({ profileId, status }) => ({ profileId, status })),
      saveProfile: (profile) => this.db.saveProfile(ProfileSchema.parse(profile)),
      saveGroup: (group) => this.db.saveConnectionGroup(group),
      onConnectionsChanged: () => this.windows.broadcast('connections-changed', null),
      ask: async (question, signal) => {
        this.mainWindow?.show()
        this.mainWindow?.flashFrame(true)
        const agreed = await this.confirmAction(question, signal)
        this.mainWindow?.flashFrame(false)
        // A question that timed out was not agreed to, whatever closed it.
        return agreed && !signal.aborted
      },
      isLocked: () => this.lock.isLocked,
      audit: (entry) => this.auditAction(entry),
    })

    this.lockReady = this.lock.load().catch((error) => console.error('[lock]', error))
    void this.api.start()
    setInterval(() => this.lock.idle(powerMonitor.getSystemIdleTime()), 15_000).unref()
    powerMonitor.on('lock-screen', () => this.lock.screenLocked())
  }

  private async handleAccess(request: IpcRequest): Promise<IpcResponse | null> {
    switch (request.channel) {
      case 'tunnels:list':
        return { success: true, data: this.tunnels.list() }
      case 'tunnels:save':
        this.tunnels.save(request.data)
        return { success: true }
      case 'tunnels:delete':
        this.tunnels.delete(request.data.id)
        return { success: true }
      case 'tunnels:open': {
        const { id } = request.data
        await this.tunnels.start(id)
        const tunnel = this.tunnels.list().find((item) => item.id === id)!
        this.auditAction({
          profileId: tunnel.profileId,
          source: 'tunnels',
          action: 'Open tunnel',
          commands: [`${tunnel.localPort} to ${tunnel.remoteHost}:${tunnel.remotePort}`],
        })
        return { success: true }
      }
      case 'tunnels:close':
        this.tunnels.close(request.data.id)
        return { success: true }
      case 'vscode:open-remote': {
        const profile = this.db.getProfile(request.data.profileId)
        if (!profile) return { success: false, error: 'That connection no longer exists' }
        const target = resolveProfileVars(profile, this.sshManager.globalVariables())
        const { alias } = await this.vscode.open(target, request.data.folder)
        this.auditAction({
          profileId: profile.id,
          source: 'vscode',
          action: 'Open in VS Code',
          commands: [request.data.folder ?? 'home'],
        })
        return { success: true, data: { alias, extension: VsCodeRemote.extensionInstalled() } }
      }
      case 'vscode:open-local': {
        const picked = await dialog.showOpenDialog(this.mainWindow!, {
          properties: ['openDirectory'],
        })
        if (!picked.canceled) await openVsCode([picked.filePaths[0]])
        return { success: true }
      }
      case 'lock:state':
        return { success: true, data: this.lock.state() }
      case 'lock:configure':
        this.lock.configure(request.data)
        return { success: true, data: this.lock.state() }
      case 'lock:set-passphrase':
        await this.lock.setPassphrase(request.data.current, request.data.next)
        return { success: true, data: this.lock.state() }
      case 'lock:lock':
        this.lock.lock()
        return { success: true }
      case 'lock:unlock':
        await this.lock.unlock(request.data.passphrase)
        return { success: true }
      default:
        return this.api.handle(request)
    }
  }

  private async runSavedSync(
    id: string,
    options: { dryRun: boolean; interactive: boolean; allowProduction: boolean; signal: AbortSignal }
  ): Promise<string> {
    const sync = this.folderSyncs().find((item) => item.id === id)
    if (!sync) throw new Error('That folder sync no longer exists')
    const plan = await this.files.planSync(sync, options.interactive)
    const count = (kind: string) => plan.actions.filter((action) => action.kind === kind).length
    const summary = `${count('copy')} copied, ${count('mkdir')} folders created, ${count('delete')} deleted`
    if (options.dryRun) {
      const list = plan.actions.map((action) => `${action.kind} ${action.on} ${action.path}`)
      return [`Would be: ${summary}`, ...list.slice(0, 500)].join('\n')
    }
    if (plan.actions.length === 0) return 'Nothing to do'
    const touchesProduction = plan.actions.some((action) => {
      const { side } = sync[action.on]
      return (
        side.kind === 'profile' &&
        this.db.getProfile(side.profileId)?.details.environment === 'production'
      )
    })
    if (touchesProduction && !options.interactive && !options.allowProduction) {
      throw new Error('This would change a production server, which the task may not do unattended')
    }
    const { id: jobId, finished } = await this.files.runSync(plan.id, {
      interactive: options.interactive,
    })
    options.signal.addEventListener('abort', () => this.files.jobs.cancel(jobId), { once: true })
    const job = await finished
    if (job.status !== 'done') throw new Error(job.errors.join('\n') || 'Stopped')
    return summary
  }

  private readonly vaultSecrets = {
    get: (account: string) => keytar.getPassword(VAULT_SERVICE, account),
    set: (account: string, value: string) => keytar.setPassword(VAULT_SERVICE, account, value),
    delete: async (account: string) => {
      await keytar.deletePassword(VAULT_SERVICE, account)
    },
  }

  private folderSyncs(): FolderSync[] {
    return FolderSyncSchema.array().parse(this.db.getSetting('folderSyncs' as never) ?? [])
  }

  private askAboutHostKey(check: HostKeyCheck): Promise<boolean> {
    const ask = async (): Promise<boolean> => {
      // Another tab to the same host may have been answered while this waited.
      const known = this.hostKeys
        .list()
        .some((key) => key.hostId === check.hostId && key.fingerprint === check.fingerprint)
      if (known) return true

      const isNew = check.status === 'new'
      const onFile = check.known.map((key) => `  ${key.type} ${key.fingerprint}`).join('\n')
      const options = {
        type: isNew ? ('question' as const) : ('warning' as const),
        title: isNew ? 'New host' : 'Host identity changed',
        message: isNew
          ? `Connect to ${check.hostId} for the first time?`
          : `WARNING: ${check.hostId} is not presenting the key it used before.`,
        detail: isNew
          ? `Its host key is\n  ${check.type} ${check.fingerprint}\n\n` +
            'Compare this with the fingerprint from the server or its administrator. ' +
            'It will be remembered, and you will be warned if it ever changes.'
          : `It presented\n  ${check.type} ${check.fingerprint}\nOn file:\n${onFile}\n\n` +
            'This happens when a server is reinstalled. It also happens when someone is ' +
            'intercepting the connection. Continue only if you know why it changed.',
        buttons: isNew ? ['Trust and connect', 'Cancel'] : ['Replace key and connect', 'Cancel'],
        defaultId: 1,
        cancelId: 1,
        noLink: true,
      }
      const { response } = this.mainWindow
        ? await dialog.showMessageBox(this.mainWindow, options)
        : await dialog.showMessageBox(options)
      const accepted = response === 0

      this.logAudit({
        userMachine: this.userMachine,
        sessionId: 'host-keys',
        profileLabel: check.hostId,
        macroName: 'Host key',
        commands: [
          `${accepted ? 'accepted' : 'declined'} ${check.status} host key ${check.type} ${check.fingerprint}`,
        ],
        result: accepted ? 'success' : 'error',
      })
      return accepted
    }

    const answer = this.hostKeyQuestions.then(ask)
    this.hostKeyQuestions = answer.catch(() => undefined)
    return answer
  }

  /** Runs a profile's attached startup script once its shell is ready. */
  private async runStartupMacro(sessionId: string) {
    const session = this.sshManager.getSession(sessionId)
    if (!session?.profile.startupMacroId) return

    const macro = this.db.getMacro(session.profile.startupMacroId)
    if (!macro) return

    const result = await this.sshManager.runMacro(sessionId, macro, {})

    this.logAudit({
      userMachine: this.userMachine,
      sessionId,
      profileId: session.profile.id!,
      macroId: macro.id,
      macroName: `${macro.name} (startup)`,
      commands: result.commands,
      result: result.success ? 'success' : 'error',
      stderrSnippet: result.error,
    })

    if (!result.error) return
    this.windows.broadcast('session-data', {
      sessionId,
      data: `\r\n\x1b[33m[startup script] ${result.error}\x1b[0m\r\n`,
    })
  }

  private setupEventHandlers() {
    // Right-click Cut/Copy/Paste in text fields, for the main window and every
    // detached terminal window. Electron has no such menu of its own; see
    // edit-context-menu.ts.
    app.on('web-contents-created', (_event, contents) => {
      contents.on('context-menu', (_menuEvent, params) => {
        const template = buildEditMenuTemplate(params)
        if (template.length === 0) return
        const window = BrowserWindow.fromWebContents(contents) ?? undefined
        Menu.buildFromTemplate(template).popup({ window })
      })
    })
    app.on('ready', () => {
      this.initServices()
      this.setupIpcHandlers()
      this.createWindow()
      this.scheduleUpdateCheck()
    })
    app.on('window-all-closed', () => {
      if (process.platform !== 'darwin') {
        app.quit()
      }
    })
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        this.createWindow()
      }
    })
    app.on('before-quit', (event) => {
      // Asked once and then allowed through: `app.quit()` fires this again, and
      // without the flag the dialog would reappear forever.
      if (!this.quitConfirmed) {
        const running = this.sshManager?.listRunningMacros() ?? []
        if (running.length > 0) {
          event.preventDefault()
          void this.confirmQuitWhileRunning(running)
          return
        }
      }

      this.assistant?.cancelAll()
      this.windows?.closeAll()
      this.files?.shutdown()
      this.api?.stop()
      this.tunnels?.closeAll()
      this.vscode?.closeAll()
      this.operations?.stop()
      this.sshManager?.shutdown()
      this.pool?.closeAll()
      this.db?.close()
    })
  }

  /**
   * Unpackaged always means "dev": load the vite server rather than the built
   * bundle, otherwise a stale dist/ silently masks the code being edited.
   */
  /**
   * Refuses to add a key under a name already in use.
   *
   * Nothing here overwrites silently — `saveSshKey` mints a fresh id, so a
   * duplicate name would create a *second* key rather than replace the first —
   * but two keys called "prod-admin" are indistinguishable in every picker that
   * shows a name, and picking the wrong one fails authentication somewhere
   * inconvenient. Refusing outright is the only outcome that cannot lose a key
   * the user still needs; deleting the old one stays a deliberate act.
   */
  /**
   * Asks before quitting with macros in flight.
   *
   * Deliberately specific about what is and is not lost. Quitting kills the
   * *macro*, not the work it started: a capture running on the far end carries
   * on quite happily, and what actually disappears is the rest of the script —
   * the wait, and whatever it was going to do with the result. Saying "a macro
   * is running" would leave the operator guessing which of those it meant.
   */
  private async confirmQuitWhileRunning(running: RunningMacro[]): Promise<void> {
    const list = running
      .map((item) => `  • ${item.macroName} — ${item.profileName}`)
      .join('\n')

    const { response } = await dialog.showMessageBox({
      type: 'warning',
      buttons: ['Quit anyway', 'Keep running'],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
      title: 'Buttons still running',
      message:
        running.length === 1
          ? 'A button is still running.'
          : `${running.length} buttons are still running.`,
      detail:
        `${list}\n\n` +
        'Quitting stops the remaining steps. Anything already started on the ' +
        'host keeps running there — a capture will carry on — but the steps ' +
        'that were going to wait for it, collect files or clean up will not happen.',
    })

    if (response === 0) {
      this.quitConfirmed = true
      app.quit()
    }
  }

  /**
   * Asks for the SecureCRT session folder, starting where it usually lives.
   *
   * The default path matters more than it looks: `%APPDATA%\VanDyke\Config\
   * Sessions` is not somewhere anyone navigates to from memory, and an import
   * that opens on the desktop is one most people abandon.
   */
  private async pickSecureCrtFolder(): Promise<string | null> {
    const [suggested] = defaultSessionPaths(
      process.platform,
      app.getPath('home'),
      process.env.APPDATA
    )

    const exists = await stat(suggested)
      .then(() => true)
      .catch(() => false)

    const result = await dialog.showOpenDialog(this.mainWindow!, {
      title: 'Choose the SecureCRT Sessions folder',
      defaultPath: exists ? suggested : app.getPath('home'),
      properties: ['openDirectory'],
      message: 'Usually Config\\Sessions inside the VanDyke folder',
    })

    return result.canceled || !result.filePaths[0] ? null : result.filePaths[0]
  }

  private assertKeyNameFree(name: string): void {
    const clash = this.db.listSshKeys().find((key) => key.name === name.trim())
    if (clash) {
      throw new Error(
        `A key named "${clash.name}" already exists (${clash.type}, ${clash.fingerprint}). ` +
          'Choose another name, or delete that key first.'
      )
    }
  }

  private resolveDevServerUrl(): string | undefined {
    if (app.isPackaged) return undefined
    return (
      (typeof MAIN_WINDOW_VITE_DEV_SERVER_URL !== 'undefined'
        ? MAIN_WINDOW_VITE_DEV_SERVER_URL
        : process.env.VITE_DEV_SERVER_URL) || DEFAULT_DEV_SERVER_URL
    )
  }

  private async createWindow() {
    this.mainWindow = new BrowserWindow({
      height: 800,
      width: 1200,
      minWidth: 800,
      minHeight: 600,
      backgroundColor: '#111827',
      webPreferences: {
        preload: join(__dirname, 'preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
      show: false,
    })

    this.windows.setMainWindow(this.mainWindow)

    const devServerUrl = this.resolveDevServerUrl()

    if (devServerUrl) {
      try {
        await this.mainWindow.loadURL(devServerUrl)
        this.mainWindow.webContents.openDevTools({ mode: 'detach' })
      } catch (error) {
        // Better a visible message than a blank window.
        console.error(`Dev server not reachable at ${devServerUrl}:`, error)
        await this.mainWindow.loadURL(
          'data:text/html,' +
            encodeURIComponent(
              `<body style="font:14px system-ui;background:#111827;color:#e5e7eb;padding:2rem">
                 <h2>Dev server not reachable</h2>
                 <p>Expected Vite at <code>${devServerUrl}</code>.</p>
                 <p>Run <code>npm run dev</code>, or <code>npm run build &amp;&amp; npx electron .</code>
                    to run against the built bundle.</p>
               </body>`
            )
        )
      }
    } else {
      await this.mainWindow.loadFile(join(__dirname, '../dist/index.html'))
    }

    this.mainWindow.once('ready-to-show', () => this.mainWindow?.show())

    this.mainWindow.webContents.setWindowOpenHandler(({ url }) => {
      shell.openExternal(url)
      return { action: 'deny' }
    })
  }

  private logAudit(entry: Omit<AuditLog, 'id' | 'timestamp'>) {
    // A Quick Connect session's `quick:` id names no saved connection, and
    // `audit_logs.profile_id` is a foreign key to one — so it is recorded with
    // no profile and a label saying what it was.
    if (isQuickProfileId(entry.profileId)) {
      const profile = this.sshManager.getSession(entry.sessionId)?.profile
      entry = {
        ...entry,
        profileId: undefined,
        profileLabel:
          entry.profileLabel ??
          (profile ? `quick: ${formatQuickTarget(profile)}` : 'quick connect'),
      }
    }
    // Secrets typed into a command must not outlive it here.
    entry = {
      ...entry,
      commands: entry.commands.map((command) => redact(command)),
      stdoutSnippet: entry.stdoutSnippet && redact(entry.stdoutSnippet),
      stderrSnippet: entry.stderrSnippet && redact(entry.stderrSnippet),
    }
    try {
      this.db.logAudit(entry)
    } catch (error) {
      console.error('Failed to write audit log:', error)
    }
  }

  private setupIpcHandlers() {
    ipcMain.handle('ipc-request', async (_event, rawRequest): Promise<IpcResponse> => {
      try {
        const request = IpcRequestSchema.parse(rawRequest)

        await this.lockReady
        if (this.lock.isLocked && !['lock:state', 'lock:unlock'].includes(request.channel)) {
          return { success: false, error: 'SmartCOM is locked' }
        }
        const handled =
          (await this.operations.handle(request)) ?? (await this.handleAccess(request))
        if (handled) return handled

        switch (request.channel) {
          // ---------------------------------------------------------- profiles
          case 'profiles:list':
            return { success: true, data: this.db.listProfiles() }

          case 'profiles:get':
            return { success: true, data: this.db.getProfile(request.data.id) }

          case 'profiles:save':
            return { success: true, data: this.db.saveProfile(request.data) }

          case 'profiles:delete': {
            await getKeychainManager().deleteAllForAccount(`${request.data.id}:`)
            this.operations.monitor.forget(request.data.id)
            this.tunnels.forget(request.data.id)
            return { success: true, data: this.db.deleteProfile(request.data.id) }
          }

          case 'profiles:test': {
            const profile = this.db.getProfile(request.data.id)
            if (!profile) return { success: false, error: 'Profile not found' }
            return { success: true, data: await this.sshManager.testConnection(profile) }
          }

          case 'files:list':
            return { success: true, data: await this.files.list(request.data) }

          case 'files:make-folder':
            await this.files.makeFolder(request.data)
            return { success: true }

          case 'files:make-file':
            await this.files.makeFile(request.data)
            return { success: true }

          case 'files:move': {
            const { side, from, to } = request.data
            return { success: true, data: await this.files.move(side, from, to) }
          }

          case 'files:chmod': {
            const { side, paths, mode, recursive } = request.data
            return { success: true, data: await this.files.chmod(side, paths, mode, recursive) }
          }

          case 'files:delete':
            return {
              success: true,
              data: { jobId: await this.files.remove(request.data.side, request.data.paths) },
            }

          case 'files:search': {
            const { place, name, content } = request.data
            return { success: true, data: await this.files.search(place, { name, content }) }
          }

          case 'files:copy': {
            const { from, to, onConflict, rename } = request.data
            return { success: true, data: await this.files.copy(from, to, onConflict, rename) }
          }

          case 'files:compare-folders': {
            const { left, right, options } = request.data
            return { success: true, data: await this.files.compareFolders(left, right, options) }
          }

          case 'files:compare-files':
            return {
              success: true,
              data: await this.files.compareFiles(request.data.left, request.data.right),
            }

          case 'files:plan-sync':
            return { success: true, data: await this.files.planSync(request.data) }

          case 'files:run-sync': {
            const { id } = await this.files.runSync(request.data.planId)
            return { success: true, data: { jobId: id } }
          }

          case 'files:syncs':
            return { success: true, data: this.folderSyncs() }

          case 'files:save-sync': {
            const sync = { ...request.data, id: request.data.id ?? randomUUID() }
            const others = this.folderSyncs().filter((item) => item.id !== sync.id)
            this.db.setSetting('folderSyncs' as never, [...others, sync] as never)
            return { success: true, data: this.folderSyncs() }
          }

          case 'files:delete-sync': {
            const kept = this.folderSyncs().filter((item) => item.id !== request.data.id)
            this.db.setSetting('folderSyncs' as never, kept as never)
            return { success: true, data: kept }
          }

          case 'files:read':
            return { success: true, data: await this.files.read(request.data) }

          case 'files:write': {
            const { place, text, basedOn } = request.data
            return { success: true, data: await this.files.write(place, text, basedOn) }
          }

          case 'files:edit-in-vscode':
            await this.files.editExternally(request.data)
            return { success: true }

          case 'files:pick-folder': {
            const picked = await dialog.showOpenDialog(this.mainWindow!, {
              properties: ['openDirectory', 'createDirectory'],
            })
            return { success: true, data: picked.canceled ? null : picked.filePaths[0] }
          }

          case 'files:jobs':
            return { success: true, data: this.files.jobs.list() }

          case 'files:cancel-job':
            this.files.jobs.cancel(request.data.id)
            return { success: true }

          case 'files:clear-jobs':
            this.files.jobs.clearFinished()
            return { success: true }

          case 'aws:profiles':
            return { success: true, data: await this.aws.listProfiles() }

          case 'aws:save-profile':
            await this.aws.saveProfile(request.data.profile, request.data.keys)
            return { success: true, data: await this.aws.listProfiles() }

          case 'aws:delete-profile':
            await this.aws.deleteProfile(request.data.name)
            return { success: true, data: await this.aws.listProfiles() }

          case 'aws:sign-in':
            return { success: true, data: await this.aws.signIn(request.data.name) }

          case 'aws:sign-out':
            await this.aws.signOut(request.data.name)
            return { success: true, data: await this.aws.listProfiles() }

          case 'aws:sso-roles':
            return {
              success: true,
              data: await this.aws.listSsoRoles(request.data.startUrl, request.data.ssoRegion),
            }

          case 'aws:org-accounts':
            return {
              success: true,
              data: await this.aws.listOrganizationAccounts(request.data.name),
            }

          case 'aws:discover': {
            const { profiles, regions } = request.data
            // One account being refused must not hide what the others found.
            const found = await Promise.all(
              profiles.map((name) =>
                this.aws.discover(name, regions, { interactive: true }).catch((error) => ({
                  instances: [],
                  problems: [`${name}: ${error instanceof Error ? error.message : error}`],
                }))
              )
            )
            return {
              success: true,
              data: {
                instances: found.flatMap((result) => result.instances),
                problems: found.flatMap((result) => result.problems),
              },
            }
          }

          case 'aws:import':
            return {
              success: true,
              data: importInstances(request.data.instances, request.data.options, this.db),
            }

          case 'ssh-config:scan':
            return {
              success: true,
              data: readSshConfig(join(homedir(), '.ssh', 'config')),
            }

          case 'ssh-config:import':
            return {
              success: true,
              data: importSshConfig(
                readSshConfig(join(homedir(), '.ssh', 'config')),
                request.data.aliases,
                this.db.listProfiles(),
                request.data.groupId,
                (profile) => this.db.saveProfile(profile)
              ),
            }

          case 'host-keys:list':
            return { success: true, data: this.hostKeys.list() }

          case 'host-keys:forget': {
            const { hostId } = request.data
            this.hostKeys.forget(hostId)
            this.logAudit({
              userMachine: this.userMachine,
              sessionId: 'host-keys',
              profileLabel: hostId,
              macroName: 'Host key',
              commands: ['forgot the host key; the next connection will ask again'],
              result: 'success',
            })
            return { success: true, data: this.hostKeys.list() }
          }

          case 'auth:pending':
            return { success: true, data: this.authPrompts.pending() }

          case 'auth:answer':
            return {
              success: true,
              data: this.authPrompts.answer(request.data.requestId, request.data.answers),
            }

          case 'profiles:scan-securecrt': {
            const folder = request.data.folder || (await this.pickSecureCrtFolder())
            if (!folder) return { success: false, error: 'Import cancelled' }

            const plan = await readSecureCrtStore(folder)
            return { success: true, data: { folder, ...plan } }
          }

          case 'profiles:import-securecrt': {
            const plan = await readSecureCrtStore(request.data.folder)

            // Folders are created first so the connections can point at them,
            // and reused by name — importing twice must not leave two "Core"
            // groups with half the hosts in each.
            const groupIds = new Map<string, string>()
            for (const group of this.db.listConnectionGroups()) {
              groupIds.set(group.name, group.id!)
            }

            let imported = 0
            const renamed: Array<{ from: string; to: string }> = []
            const existingNames = new Set(this.db.listProfiles().map((p) => p.name))

            for (const candidate of plan.candidates) {
              let groupId: string | undefined
              if (candidate.group) {
                if (!groupIds.has(candidate.group)) {
                  const created = this.db.saveConnectionGroup({
                    name: candidate.group,
                    sortOrder: 0,
                  } as never)
                  groupIds.set(candidate.group, created.id!)
                }
                groupId = groupIds.get(candidate.group)
              }

              // Connection names are unique in the database, so a clash has to
              // be resolved rather than allowed to fail the whole import.
              let name = candidate.name
              if (existingNames.has(name)) {
                let counter = 2
                while (existingNames.has(`${candidate.name} (${counter})`)) counter++
                name = `${candidate.name} (${counter})`
                renamed.push({ from: candidate.name, to: name })
              }
              existingNames.add(name)

              this.db.saveProfile(
                ProfileSchema.parse({
                  name,
                  groupId,
                  transport: candidate.transport,
                  host: candidate.host ?? '',
                  port: candidate.port ?? 22,
                  // The schema requires a username for SSH; SecureCRT often has
                  // none because the operator types it at connect time.
                  username: candidate.username || 'root',
                  authMethod: 'password',
                  serialPath: candidate.serialPath,
                  baudRate: candidate.baudRate ?? 115200,
                })
              )
              imported++
            }

            return {
              success: true,
              data: {
                imported,
                renamed,
                skipped: plan.skipped,
                unsupported: plan.unsupported,
              },
            }
          }

          case 'profiles:export-securecrt': {
            // Saved connections only — buttons, audit history, logs, globals and
            // assistant settings have no SecureCRT equivalent and are not tried.
            const bundle = this.db.exportConnections(request.data.profileIds)
            if (bundle.profiles.length === 0) {
              return { success: false, error: 'No connections to export' }
            }

            const { csv, summary } = toSecureCrtCsv(bundle.profiles, bundle.groups, {
              includeUsernames: request.data.includeUsernames,
            })

            if (summary.exported === 0) {
              return {
                success: false,
                error:
                  'None of the selected connections can be imported by SecureCRT. ' +
                  `${summary.unsupported.length} unsupported, ${summary.skipped.length} incomplete.`,
              }
            }

            const stamp = new Date().toISOString().split('T')[0]
            const result = await dialog.showSaveDialog(this.mainWindow!, {
              title: 'Export connections for SecureCRT',
              defaultPath: `smartcom-connections-${stamp}.csv`,
              filters: [{ name: 'CSV', extensions: ['csv'] }],
            })
            if (result.canceled || !result.filePath) {
              return { success: false, error: 'Export cancelled' }
            }

            writeFileSync(result.filePath, csv, 'utf8')

            // The instructions sit beside the file because an export is often
            // carried to another machine and imported days later by someone
            // else, who will not have seen whatever the UI said at the time.
            const readmePath = result.filePath.replace(/\.csv$/i, '') + '-README.txt'
            writeFileSync(
              readmePath,
              importInstructions(summary, basename(result.filePath)),
              'utf8'
            )

            return {
              success: true,
              data: { filePath: result.filePath, readmePath, ...summary },
            }
          }

          case 'profiles:export': {
            const bundle = this.db.exportConnections(request.data.profileIds)
            if (bundle.profiles.length === 0) {
              return { success: false, error: 'No connections to export' }
            }

            const result = await dialog.showSaveDialog(this.mainWindow!, {
              title: 'Export connections',
              defaultPath: `connections-${new Date().toISOString().split('T')[0]}.connections.json`,
              filters: [{ name: 'Connections', extensions: ['json'] }],
            })
            if (result.canceled || !result.filePath) {
              return { success: false, error: 'Export cancelled' }
            }

            // A password that is only a password-manager reference,
            // {{secret:NAME}}, names an entry and holds no secret, so it
            // travels with the connection. A real password never does.
            const withRefs = await Promise.all(
              bundle.profiles.map(async (profile) => {
                const stored = profile.id
                  ? await keytar.getPassword(VAULT_SERVICE, `${profile.id}:password`)
                  : null
                return singleSecretRef(stored) ? { ...profile, password: stored!.trim() } : profile
              })
            )

            writeFileSync(
              result.filePath,
              JSON.stringify({ ...bundle, profiles: withRefs }, null, 2),
              'utf8'
            )
            return {
              success: true,
              data: {
                filePath: result.filePath,
                profiles: bundle.profiles.length,
                groups: bundle.groups.length,
              },
            }
          }

          case 'profiles:import': {
            const result = await dialog.showOpenDialog(this.mainWindow!, {
              title: 'Import connections',
              properties: ['openFile'],
              filters: [{ name: 'Connections', extensions: ['json'] }],
            })
            if (result.canceled || result.filePaths.length === 0) {
              return { success: false, error: 'Import cancelled' }
            }

            let bundle
            let raw: { profiles?: Array<{ password?: unknown }> }
            try {
              raw = JSON.parse(readFileSync(result.filePaths[0], 'utf8'))
              bundle = ConnectionBundleSchema.parse(raw)
            } catch (parseError) {
              return {
                success: false,
                error: `Not a valid connections file: ${
                  parseError instanceof Error ? parseError.message.split('\n')[0] : parseError
                }`,
              }
            }

            const { profileIds, ...imported } = this.db.importConnections(bundle)

            // Only a bare {{secret:NAME}} reference is accepted as a password
            // (see profiles:export). Anything else in the field is ignored, so
            // a hand-edited file cannot plant a real password in the keychain.
            let passwordRefs = 0
            for (const [index, id] of profileIds.entries()) {
              const value = raw.profiles?.[index]?.password
              if (typeof value !== 'string' || singleSecretRef(value) === null) continue
              await keytar.setPassword(VAULT_SERVICE, `${id}:password`, value.trim())
              passwordRefs++
            }

            return {
              success: true,
              data: { ...imported, passwordRefs, filePath: result.filePaths[0] },
            }
          }

          // ---------------------------------------------------- connection groups
          case 'groups:list':
            return { success: true, data: this.db.listConnectionGroups() }

          case 'groups:save':
            return { success: true, data: this.db.saveConnectionGroup(request.data) }

          case 'groups:delete':
            return { success: true, data: this.db.deleteConnectionGroup(request.data.id) }

          // ----------------------------------------------------------- serial
          case 'serial:list-ports': {
            try {
              const { SerialPort } = await import('serialport')
              const ports = await SerialPort.list()
              return {
                success: true,
                data: ports.map((port) => ({
                  path: port.path,
                  manufacturer: port.manufacturer,
                  serialNumber: port.serialNumber,
                  friendlyName: (port as { friendlyName?: string }).friendlyName,
                  productId: port.productId,
                  vendorId: port.vendorId,
                })),
              }
            } catch (error) {
              return {
                success: false,
                error: `Could not enumerate serial ports: ${
                  error instanceof Error ? error.message : error
                }`,
              }
            }
          }

          // ----------------------------------------------------- local shells
          case 'local:list-shells': {
            try {
              return { success: true, data: await detectLocalShells() }
            } catch (error) {
              return {
                success: false,
                error: `Could not list local shells: ${
                  error instanceof Error ? error.message : error
                }`,
              }
            }
          }

          // ---------------------------------------------------------- sessions
          case 'sessions:list':
            return { success: true, data: this.sshManager.listSessions() }

          case 'sessions:reconnect':
            return {
              success: true,
              data: { started: this.sshManager.reconnectSession(request.data.sessionId) },
            }

          case 'sessions:open': {
            const profile = this.db.getProfile(request.data.profileId)
            if (!profile) return { success: false, error: 'Profile not found' }

            const settings = this.db.getAllSettings()
            const sessionId = await this.sshManager.createSession(profile, {
              autoLog: settings.autoStartSessionLog ?? false,
            })
            return { success: true, data: { sessionId } }
          }

          case 'sessions:open-quick': {
            // A one-off SSH session: nothing is saved — not the connection,
            // not the password. The profile only lives on the session.
            const { secret, ...spec } = QuickConnectSchema.parse(request.data)
            const profile = ProfileSchema.parse({
              ...spec,
              id: `${QUICK_ID_PREFIX}${randomUUID()}`,
              name: formatQuickTarget(spec),
              transport: 'ssh',
              keyId: spec.authMethod === 'key' ? spec.keyId : undefined,
              keyPath: spec.authMethod === 'key' && !spec.keyId ? spec.keyPath : undefined,
            })

            const settings = this.db.getAllSettings()
            const sessionId = await this.sshManager.createSession(profile, {
              autoLog: settings.autoStartSessionLog ?? false,
              transientSecret: secret,
            })
            return { success: true, data: { sessionId } }
          }

          case 'sessions:open-many': {
            const settings = this.db.getAllSettings()
            const autoLog = settings.autoStartSessionLog ?? false

            // Opened concurrently so a slow host does not hold up the rest;
            // each entry reports its own outcome.
            const opened = await Promise.all(
              request.data.profileIds.map(async (profileId) => {
                const profile = this.db.getProfile(profileId)
                if (!profile) {
                  return { profileId, error: 'Profile not found' as const }
                }
                try {
                  const sessionId = await this.sshManager.createSession(profile, { autoLog })
                  return { profileId, sessionId, profileName: profile.name }
                } catch (error) {
                  return {
                    profileId,
                    profileName: profile.name,
                    error: error instanceof Error ? error.message : 'Failed to open session',
                  }
                }
              })
            )

            return { success: true, data: { opened } }
          }

          case 'sessions:close': {
            const { sessionId, force } = request.data

            // Closing kills the shell the macro is writing into, so the run
            // dies with it. Refuse and report rather than asking here: a dialog
            // raised from the main process would block every window, and the
            // renderer can say what is being lost in its own words.
            // Refusal is a result, not an error: the renderer's `invoke` throws
            // on `success: false` and drops the payload, so reporting it that
            // way would lose the very detail the warning needs to be specific.
            const busy = this.sshManager.listRunningMacros().find((m) => m.sessionId === sessionId)
            if (busy && !force) {
              return { success: true, data: { closed: false, blockedBy: busy } }
            }

            const closed = this.sshManager.closeSession(sessionId)
            this.windows.forgetSession(sessionId)
            // The explorer pane goes with the session, and anything still
            // queued for it is cancelled: those transfers cannot succeed, and
            // a queue full of items that will never move is worse than none.
            this.sftp.forgetSession(sessionId)
            return { success: true, data: { closed } }
          }

          case 'macros:running':
            return { success: true, data: this.sshManager.listRunningMacros() }

          case 'sessions:scrollback':
            return {
              success: true,
              data: { data: this.sshManager.getScrollback(request.data.sessionId) },
            }

          case 'sessions:send': {
            const sent = this.sshManager.sendToSession(request.data.sessionId, request.data.text)
            return { success: true, data: { sent } }
          }

          case 'sessions:paste': {
            const sent = this.sshManager.pasteToSession(request.data.sessionId, request.data.text)
            return { success: true, data: { sent } }
          }

          case 'sessions:insert-suggestion':
            return {
              success: true,
              data: this.sshManager.insertSuggestion(request.data.sessionId, request.data.text),
            }

          case 'sessions:broadcast': {
            const allowed = new Set(this.guard.forBroadcast(request.data.sessionIds))
            const results = request.data.sessionIds.map((id) => ({
              sessionId: id,
              sent: allowed.has(id) && this.sshManager.sendToSession(id, request.data.text),
            }))
            return { success: true, data: { results } }
          }

          case 'sessions:resize':
            return {
              success: true,
              data: {
                resized: this.sshManager.resizeSession(
                  request.data.sessionId,
                  request.data.cols,
                  request.data.rows
                ),
              },
            }

          /**
           * Fetches one file from the host, for the operator.
           *
           * Deliberately not confined to the transfer folder, unlike the
           * `download` macro step. That confinement exists because a button
           * from the exchange supplies its own paths and could write anywhere;
           * here the remote path is typed by the person at the keyboard and the
           * destination is chosen in the operating system's own save dialog.
           * Both ends are a deliberate choice made in the moment, which is the
           * same trust model as any browser download — and confining it would
           * make the feature useless for its actual purpose, which is getting a
           * capture or a config off a device and into wherever the work is.
           */
          case 'sessions:download-file': {
            const { sessionId, remotePath } = request.data
            const session = this.sshManager.getSession(sessionId)

            if (!session) return { success: false, error: 'Session not found' }

            // Trailing slashes and stray whitespace are the two things people
            // paste in from a terminal; neither is a path SFTP will stat.
            const remote = remotePath.trim().replace(/\/+$/, '')
            if (!remote) return { success: false, error: 'Enter the path of the file to download.' }

            // Ask the host about the file *before* asking where to put it.
            // Choosing a destination and only then being told the path was
            // wrong is a pointless round of a file dialog, and it is the
            // mistake people make most — a typo, or a path copied with the
            // prompt still attached.
            try {
              const stats = await this.sshManager.statRemoteFile(sessionId, remote)

              if (stats.isDirectory) {
                return {
                  success: false,
                  error: `${remote} is a folder. Downloads take one file at a time.`,
                }
              }
            } catch (error) {
              return {
                success: false,
                error: error instanceof Error ? error.message : String(error),
              }
            }

            const suggested = remote.split('/').pop() || 'download'

            const target = await dialog.showSaveDialog(this.mainWindow!, {
              title: `Save ${suggested} from ${session.profile.name}`,
              defaultPath: join(app.getPath('downloads'), suggested),
            })

            if (target.canceled || !target.filePath) {
              return { success: false, error: 'Download cancelled' }
            }

            // `fastGet` reports every chunk, which for a hundred-megabyte
            // capture is thousands of callbacks. Throttled to something a
            // progress bar can actually use — the renderer cannot paint faster
            // than this anyway, and flooding IPC to say "0.03% more" competes
            // with the terminal for the same thread.
            let lastReport = 0

            try {
              const { bytes } = await this.sshManager.downloadFile(
                sessionId,
                remote,
                target.filePath,
                (transferred, total) => {
                  const now = Date.now()
                  if (transferred < total && now - lastReport < 100) return
                  lastReport = now

                  this.windows.broadcast('file-transfer-progress', {
                    sessionId,
                    remotePath: remote,
                    transferred,
                    total,
                  })
                },
                // The operator started this, so a macro cancelled earlier on
                // this session must not abort it.
                { honourMacroCancel: false }
              )

              // Auditable like anything else that touched the device. The path
              // is recorded, never the contents.
              this.logAudit({
                userMachine: this.userMachine,
                sessionId,
                profileId: session.profile.id!,
                macroName: 'File download',
                commands: [`sftp get ${remote} -> ${target.filePath}`],
                result: 'success',
              })

              return {
                success: true,
                data: { bytes, localPath: target.filePath, remotePath: remote },
              }
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error)

              this.logAudit({
                userMachine: this.userMachine,
                sessionId,
                profileId: session.profile.id!,
                macroName: 'File download',
                commands: [`sftp get ${remote}`],
                result: 'error',
                stderrSnippet: message,
              })

              return { success: false, error: message }
            }
          }

          // ---------------------------------------------------- SFTP explorer
          case 'sftp:list': {
            try {
              return {
                success: true,
                data: await this.sshManager.listRemoteDirectory(
                  request.data.sessionId,
                  request.data.path
                ),
              }
            } catch (error) {
              return {
                success: false,
                error: error instanceof Error ? error.message : String(error),
              }
            }
          }

          case 'sftp:panes':
            return { success: true, data: { sessionIds: this.sftp.listPanes() } }

          case 'sftp:open-pane':
            return {
              success: true,
              data: { sessionIds: this.sftp.openPane(request.data.sessionId) },
            }

          case 'sftp:close-pane':
            return {
              success: true,
              data: { sessionIds: this.sftp.closePane(request.data.sessionId) },
            }

          case 'sftp:enqueue': {
            const { sessionId, files } = request.data
            const session = this.sshManager.getSession(sessionId)

            if (!session) return { success: false, error: 'Session not found' }

            // A folder in the selection means walking it on the host first, so
            // the operator is told what they are about to get before any
            // folder picker, and asked once before anything is written.
            if (files.some((file) => file.isDirectory)) {
              const folders = files.filter((file) => file.isDirectory).length
              let directory = ''

              try {
                const chosen = await dialog.showOpenDialog(this.mainWindow!, {
                  title: `Save ${files.length} item${files.length === 1 ? '' : 's'} from ${session.profile.name}`,
                  defaultPath: app.getPath('downloads'),
                  properties: ['openDirectory', 'createDirectory'],
                  buttonLabel: 'Save here',
                })

                if (chosen.canceled || !chosen.filePaths[0]) {
                  return { success: false, error: 'Download cancelled' }
                }
                directory = chosen.filePaths[0]

                const plan = await this.sshManager.withRemoteReaddir(sessionId, (readdir) =>
                  planDownload(files, directory, readdir)
                )

                if (plan.files.length === 0 && plan.directories.length === 0) {
                  return { success: false, error: 'There was nothing to download.' }
                }

                const notes = [
                  plan.skipped.length > 0
                    ? `${plan.skipped.length} link${plan.skipped.length === 1 ? ' is' : 's are'} skipped.`
                    : '',
                  plan.unreadable.length > 0
                    ? `${plan.unreadable.length} folder${plan.unreadable.length === 1 ? '' : 's'} could not be read and ${plan.unreadable.length === 1 ? 'is' : 'are'} left out: ` +
                      plan.unreadable
                        .slice(0, 3)
                        .map((item) => item.remotePath)
                        .join(', ') +
                      (plan.unreadable.length > 3 ? ', …' : '') +
                      '.'
                    : '',
                ].filter(Boolean)

                const answer = await dialog.showMessageBox(this.mainWindow!, {
                  type: 'question',
                  title: 'Download',
                  message:
                    `Download ${plan.files.length} file${plan.files.length === 1 ? '' : 's'} ` +
                    `(${formatSftpBytes(plan.bytes)}) in ${plan.directories.length} folder${plan.directories.length === 1 ? '' : 's'} ` +
                    `from ${session.profile.name} to ${directory}?`,
                  detail: [
                    `Each folder is saved under its own name; one that is already there is saved alongside as "name (2)".`,
                    ...notes,
                  ].join(' '),
                  buttons: ['Download', 'Cancel'],
                  defaultId: 0,
                  cancelId: 1,
                })

                if (answer.response !== 0) return { success: false, error: 'Download cancelled' }

                await makeLocalDirectories(plan.directories)
                const ids = this.sftp.enqueueDownloads(sessionId, plan.files)

                this.logAudit({
                  userMachine: this.userMachine,
                  sessionId,
                  profileId: session.profile.id!,
                  macroName: 'Folder download',
                  commands: [
                    ...files
                      .filter((file) => file.isDirectory)
                      .map((file) => `sftp get -r ${file.remotePath} -> ${directory}`),
                    ...plan.files.map((file) => `sftp get ${file.remotePath}`),
                  ],
                  result: 'success',
                })

                return {
                  success: true,
                  data: { queued: ids.length, directory, folders },
                }
              } catch (error) {
                return {
                  success: false,
                  error: error instanceof Error ? error.message : String(error),
                }
              }
            }

            // The destination is chosen once, in the system's own picker.
            // Prompting per file is unusable for a queue, and confining it to
            // the transfer folder would defeat the point of a file browser —
            // this is the operator downloading, not a shared button writing.
            const chosen = await dialog.showOpenDialog(this.mainWindow!, {
              title: `Save ${files.length} file${files.length === 1 ? '' : 's'} from ${session.profile.name}`,
              defaultPath: app.getPath('downloads'),
              properties: ['openDirectory', 'createDirectory'],
              buttonLabel: 'Save here',
            })

            if (chosen.canceled || !chosen.filePaths[0]) {
              return { success: false, error: 'Download cancelled' }
            }

            const ids = this.sftp.enqueue(sessionId, chosen.filePaths[0], files)

            this.logAudit({
              userMachine: this.userMachine,
              sessionId,
              profileId: session.profile.id!,
              macroName: 'File download',
              commands: files.map((file) => `sftp get ${file.remotePath}`),
              result: 'success',
            })

            return { success: true, data: { queued: ids.length, directory: chosen.filePaths[0] } }
          }

          case 'sftp:upload': {
            const { sessionId, remoteDirectory, pick, paths } = request.data
            const session = this.sshManager.getSession(sessionId)

            if (!session) return { success: false, error: 'Session not found' }

            let chosen = paths ?? []

            if (pick) {
              const picked = await dialog.showOpenDialog(this.mainWindow!, {
                title: `Upload to ${remoteDirectory} on ${session.profile.name}`,
                properties:
                  pick === 'folder'
                    ? ['openDirectory', 'multiSelections']
                    : ['openFile', 'multiSelections'],
                buttonLabel: 'Upload',
              })
              if (picked.canceled) return { success: false, error: 'Upload cancelled' }
              chosen = picked.filePaths
            }

            if (chosen.length === 0) return { success: false, error: 'Upload cancelled' }

            try {
              const plan = await planUpload(chosen, remoteDirectory)

              if (plan.files.length === 0 && plan.directories.length === 0) {
                return { success: false, error: 'There was nothing to upload.' }
              }

              const what = [
                `${plan.files.length} file${plan.files.length === 1 ? '' : 's'} (${formatSftpBytes(plan.bytes)})`,
                plan.directories.length > 0
                  ? `${plan.directories.length} folder${plan.directories.length === 1 ? '' : 's'}`
                  : '',
              ]
                .filter(Boolean)
                .join(' in ')

              // Writing to a device is the one thing this explorer did not do
              // before, so it is asked once, with everything on the table.
              const answer = await dialog.showMessageBox(this.mainWindow!, {
                type: 'question',
                title: 'Upload',
                message: `Upload ${what} to ${remoteDirectory} on ${session.profile.name}?`,
                detail:
                  'Files with the same name there are replaced.' +
                  (plan.skipped.length > 0
                    ? ` ${plan.skipped.length} link${plan.skipped.length === 1 ? ' is' : 's are'} skipped.`
                    : ''),
                buttons: ['Upload', 'Cancel'],
                defaultId: 0,
                cancelId: 1,
              })

              if (answer.response !== 0) return { success: false, error: 'Upload cancelled' }

              await this.sshManager.makeRemoteDirectories(sessionId, plan.directories)
              const ids = this.sftp.enqueueUploads(sessionId, plan.files)

              this.logAudit({
                userMachine: this.userMachine,
                sessionId,
                profileId: session.profile.id!,
                macroName: 'File upload',
                commands: [
                  ...plan.directories.map((directory) => `sftp mkdir ${directory}`),
                  ...plan.files.map((file) => `sftp put ${file.remotePath}`),
                ],
                result: 'success',
              })

              return {
                success: true,
                data: { queued: ids.length, directories: plan.directories.length },
              }
            } catch (error) {
              return {
                success: false,
                error: error instanceof Error ? error.message : String(error),
              }
            }
          }

          case 'sftp:queue':
            return { success: true, data: this.sftp.getQueue() }

          case 'sftp:cancel':
            this.sftp.cancel(request.data.transferId)
            return { success: true, data: this.sftp.getQueue() }

          case 'sftp:cancel-all':
            this.sftp.cancelAll()
            return { success: true, data: this.sftp.getQueue() }

          case 'sftp:clear-finished':
            this.sftp.clearFinished()
            return { success: true, data: this.sftp.getQueue() }

          case 'sftp:retry':
            this.sftp.retry(request.data.transferId)
            return { success: true, data: this.sftp.getQueue() }

          case 'sftp:reveal': {
            const transfer = this.sftp
              .getQueue()
              .transfers.find((item) => item.id === request.data.transferId)

            if (!transfer || transfer.status !== 'done') {
              return { success: false, error: 'That download has not finished.' }
            }

            shell.showItemInFolder(transfer.localPath)
            return { success: true, data: { revealed: true } }
          }

          // --------------------------------------------------- session logging
          case 'sessions:log-start': {
            const settings = this.db.getAllSettings()
            const started = this.sshManager.startLogging(
              request.data.sessionId,
              request.data.filePath,
              request.data.format ?? settings.sessionLogFormat ?? 'plain'
            )
            return { success: true, data: started }
          }

          case 'sessions:log-stop':
            return {
              success: true,
              data: { stopped: this.sshManager.stopLogging(request.data.sessionId) },
            }

          case 'sessions:log-status':
            return { success: true, data: this.sshManager.getLogStatus() }

          case 'sessions:log-reveal': {
            const status = this.sshManager.getLogStatus()[request.data.sessionId]
            if (!status) return { success: false, error: 'No active log for this session' }
            shell.showItemInFolder(status.path)
            return { success: true, data: { path: status.path } }
          }

          // ------------------------------------------------------------ macros
          case 'macros:list':
            return { success: true, data: this.db.listMacros() }

          case 'macros:get':
            return { success: true, data: this.db.getMacro(request.data.id) }

          case 'macros:save':
            return { success: true, data: this.db.saveMacro(request.data) }

          case 'macros:delete':
            return { success: true, data: this.db.deleteMacro(request.data.id) }

          case 'macros:copy':
            return {
              success: true,
              data: this.db.copyMacro(request.data.id, request.data.targetSetId, request.data.name),
            }

          case 'macros:toggle-favourite':
            return { success: true, data: this.db.toggleFavourite(request.data.id) }

          case 'macros:cancel':
            this.sshManager.cancelMacro(request.data.sessionId)
            return { success: true, data: { cancelled: true } }

          case 'macros:resume':
            return {
              success: true,
              data: { resumed: this.sshManager.resumeMacro(request.data.sessionId) },
            }

          case 'macros:submit-form':
            return {
              success: true,
              data: {
                delivered: this.sshManager.submitMacroForm(
                  request.data.requestId,
                  request.data.values
                ),
              },
            }

          case 'scripts:list': {
            const root = this.scriptLibraryRoot()
            return { success: true, data: { root, entries: await listLibrary(root) } }
          }

          case 'scripts:read':
            return {
              success: true,
              data: await readScript(this.scriptLibraryRoot(), request.data.path),
            }

          case 'scripts:choose-folder': {
            const result = await dialog.showOpenDialog({
              title: 'Choose the folder holding your scripts',
              properties: ['openDirectory', 'createDirectory'],
              defaultPath: this.scriptLibraryRoot() || undefined,
            })
            if (result.canceled || !result.filePaths[0]) {
              return { success: true, data: { cancelled: true } }
            }

            const chosen = result.filePaths[0]
            this.db.setSetting('scriptLibraryDir' as keyof Settings, chosen)
            return {
              success: true,
              data: { cancelled: false, root: chosen, entries: await listLibrary(chosen) },
            }
          }

          case 'scripts:reveal': {
            const root = this.scriptLibraryRoot()
            if (root) await shell.openPath(root)
            return { success: true, data: { revealed: Boolean(root) } }
          }

          case 'scripts:run': {
            await this.guard.before(request.data.sessionId, 'this script')
            // Globals apply here too, so `--log {{KBSTECHLOG}}` in the arguments
            // box behaves the same as it does inside a button.
            const globals = loadGlobals(this.globalsPath()).values

            const { remotePath, name } = await this.sshManager.stageScript(
              request.data.sessionId,
              request.data.path,
              interpolate(request.data.remoteDir || '/tmp', globals)
            )

            const line = buildScriptCommand({
              remotePath,
              interpreter: interpolate(request.data.interpreter ?? '', globals) || undefined,
              args: interpolate(request.data.args ?? '', globals) || undefined,
              cleanup: request.data.cleanup,
            })

            await this.sshManager.sendToSession(request.data.sessionId, `${line}${ENTER}`)
            return { success: true, data: { remotePath, name, command: line } }
          }

          // -------------------------------------------------- global variables
          case 'globals:get': {
            const filePath = this.globalsPath()
            const text = readGlobalsText(filePath)
            const parsed = loadGlobals(filePath)
            return {
              success: true,
              data: { path: filePath, text, vars: parsed.vars, problems: parsed.problems },
            }
          }

          case 'globals:save': {
            const filePath = this.globalsPath()
            writeGlobalsText(filePath, request.data.text)

            const parsed = loadGlobals(filePath)
            return {
              success: true,
              data: {
                path: filePath,
                text: readGlobalsText(filePath),
                vars: parsed.vars,
                problems: parsed.problems,
              },
            }
          }

          case 'globals:reveal': {
            // Created first: opening a path that does not exist yet just fails
            // silently, which reads as the button doing nothing.
            const filePath = ensureGlobalsFile(this.globalsPath())
            await shell.openPath(filePath)
            return { success: true, data: { path: filePath } }
          }

          case 'macros:submit-confirm':
            return {
              success: true,
              data: {
                delivered: this.sshManager.submitMacroConfirm(
                  request.data.requestId,
                  request.data.confirmed
                ),
              },
            }

          case 'macros:run': {
            const { macroId, sessionId, variables, fromStep, toStep } = request.data
            const stored = this.db.getMacro(macroId)
            const session = this.sshManager.getSession(sessionId)

            if (!stored) return { success: false, error: 'Macro not found' }
            if (!session) return { success: false, error: 'Session not found' }

            // A button with Open host / Broadcast steps runs in stretches: the
            // window does those steps and sends the ones between them here.
            const macro =
              fromStep !== undefined || toStep !== undefined
                ? { ...stored, steps: stored.steps.slice(fromStep ?? 0, toStep ?? stored.steps.length) }
                : stored

            await this.guard.before(sessionId, `"${stored.name}"`, (fromStep ?? 0) > 0)
            const result = await this.sshManager.runMacro(sessionId, macro, variables)

            this.logAudit({
              userMachine: this.userMachine,
              sessionId,
              profileId: session.profile.id!,
              macroId: macro.id,
              macroName: macro.name,
              // Commands actually issued, including those from called sets.
              commands: result.commands,
              result: result.success ? 'success' : 'error',
              stderrSnippet: result.error,
            })

            return { success: true, data: result }
          }

          // -------------------------------------------------------- macro sets
          case 'macro-sets:list':
            return { success: true, data: this.db.listMacroSets() }

          case 'macro-sets:save':
            return { success: true, data: this.db.saveMacroSet(request.data) }

          case 'macro-sets:delete':
            return { success: true, data: this.db.deleteMacroSet(request.data.id) }

          case 'macro-sets:export': {
            const bundle = this.db.exportMacroSets(request.data.setIds)
            if (bundle.sets.length === 0) {
              return { success: false, error: 'No matching button sets to export' }
            }

            const suggested =
              bundle.sets.length === 1
                ? `${bundle.sets[0].name.replace(/[^\w.-]+/g, '_')}.buttons.json`
                : `button-sets-${new Date().toISOString().split('T')[0]}.buttons.json`

            const result = await dialog.showSaveDialog(this.mainWindow!, {
              title: 'Export button sets',
              defaultPath: suggested,
              filters: [{ name: 'Button set', extensions: ['json'] }],
            })
            if (result.canceled || !result.filePath) {
              return { success: false, error: 'Export cancelled' }
            }

            writeFileSync(result.filePath, JSON.stringify(bundle, null, 2), 'utf8')
            return {
              success: true,
              data: {
                filePath: result.filePath,
                sets: bundle.sets.length,
                macros: bundle.macros.length,
              },
            }
          }

          case 'macro-sets:import': {
            const result = await dialog.showOpenDialog(this.mainWindow!, {
              title: 'Import button sets',
              properties: ['openFile'],
              filters: [{ name: 'Button set', extensions: ['json'] }],
            })
            if (result.canceled || result.filePaths.length === 0) {
              return { success: false, error: 'Import cancelled' }
            }

            let bundle
            try {
              bundle = ButtonSetBundleSchema.parse(
                JSON.parse(readFileSync(result.filePaths[0], 'utf8'))
              )
            } catch (parseError) {
              // A clear message beats a raw zod dump for a hand-edited file.
              return {
                success: false,
                error: `Not a valid button set file: ${
                  parseError instanceof Error ? parseError.message.split('\n')[0] : parseError
                }`,
              }
            }

            const imported = this.db.importMacroSets(bundle)
            return { success: true, data: { ...imported, filePath: result.filePaths[0] } }
          }

          // -------------------------------------------------------- audit logs
          case 'logs:query':
            return { success: true, data: this.db.queryLogs(request.data) }

          case 'logs:export': {
            const rows = this.db.queryLogs(request.data.filters)
            const result = await dialog.showSaveDialog(this.mainWindow!, {
              defaultPath: `smartcom-revisited-logs-${new Date().toISOString().split('T')[0]}.${request.data.format}`,
              filters: [
                {
                  name: request.data.format.toUpperCase(),
                  extensions: [request.data.format],
                },
              ],
            })

            if (result.canceled || !result.filePath) {
              return { success: false, error: 'Export cancelled' }
            }

            const content =
              request.data.format === 'csv'
                ? this.exportToCsv(rows)
                : JSON.stringify(rows, null, 2)

            writeFileSync(result.filePath, content, 'utf8')
            return { success: true, data: { filePath: result.filePath } }
          }

          // ---------------------------------------------------------- settings
          case 'settings:get':
            return { success: true, data: this.db.getAllSettings() }

          case 'settings:save': {
            const cloudBefore = this.cloudSettings()

            for (const [key, value] of Object.entries(request.data)) {
              this.db.setSetting(key as keyof Settings, value)
            }
            if ('broadcastInput' in request.data) this.guard.broadcastChanged()

            const updated = this.db.getAllSettings()
            this.sshManager.configureLogging({
              directory: updated.sessionLogDir || undefined,
              format: updated.sessionLogFormat,
            })

            // The Settings dialog can change the cloud server and the enabled
            // flag, and it writes them through this generic path rather than
            // `cloud:save-settings`. Without this the service keeps the
            // previous server's binding, and "signed in" would go on being
            // reported from a credential belonging to a host the app is no
            // longer talking to.
            const cloudAfter = this.cloudSettings()

            if (
              cloudAfter.baseUrl !== cloudBefore.baseUrl ||
              cloudAfter.enabled !== cloudBefore.enabled
            ) {
              await this.cloud.initialize()
              if (cloudAfter.enabled) void this.cloud.loadAccount()
            }

            // The interval is a setting, so the timer has to be rebuilt when it
            // changes — otherwise turning sync down to manual leaves the old
            // timer running until the app is restarted.
            if ('cloudSyncIntervalMinutes' in request.data) {
              this.scheduleSync()
            }

            return { success: true, data: updated }
          }

          // ------------------------------------------------------------- keys
          case 'keys:list':
            return { success: true, data: this.db.listSshKeys() }

          case 'keys:generate': {
            const { name, type, bits, comment, passphrase } = request.data

            this.assertKeyNameFree(name)

            const generated = await generateKeyPair({ type, bits, comment, passphrase })

            const saved = this.db.saveSshKey({
              name,
              type,
              // ed25519 has no size to choose — the curve fixes it — so record 0
              // rather than the RSA default, which the key list would print as
              // a meaningless "ed25519 4096".
              bits: type === 'ed25519' ? 0 : bits,
              publicKey: generated.publicKey,
              fingerprint: generated.fingerprint,
              comment,
              hasPassphrase: Boolean(passphrase),
            })

            await keytar.setPassword(VAULT_SERVICE, keyVaultAccount(saved.id!), generated.privateKeyPem)
            if (passphrase) {
              await keytar.setPassword(VAULT_SERVICE, keyPassphraseAccount(saved.id!), passphrase)
            }

            return { success: true, data: saved }
          }

          case 'keys:import': {
            const { name, privateKey, passphrase, comment } = request.data

            this.assertKeyNameFree(name)

            const derived = await publicKeyFromPrivate(privateKey, passphrase, comment || name)

            const saved = this.db.saveSshKey({
              name,
              type: derived.type,
              bits: 0,
              publicKey: derived.publicKey,
              fingerprint: derived.fingerprint,
              comment,
              hasPassphrase: Boolean(passphrase),
            })

            await keytar.setPassword(VAULT_SERVICE, keyVaultAccount(saved.id!), privateKey)
            if (passphrase) {
              await keytar.setPassword(VAULT_SERVICE, keyPassphraseAccount(saved.id!), passphrase)
            }

            return { success: true, data: saved }
          }

          case 'keys:delete': {
            await keytar.deletePassword(VAULT_SERVICE, keyVaultAccount(request.data.id))
            await keytar.deletePassword(VAULT_SERVICE, keyPassphraseAccount(request.data.id))
            return { success: true, data: this.db.deleteSshKey(request.data.id) }
          }

          case 'keys:get-public': {
            const key = this.db.getSshKey(request.data.id)
            if (!key) return { success: false, error: 'Key not found' }
            return { success: true, data: { publicKey: key.publicKey, fingerprint: key.fingerprint } }
          }

          case 'keys:export-private': {
            const key = this.db.getSshKey(request.data.id)
            if (!key) return { success: false, error: 'Key not found' }

            const pem = await keytar.getPassword(VAULT_SERVICE, keyVaultAccount(key.id!))
            if (!pem) return { success: false, error: 'Private key missing from the vault' }

            const result = await dialog.showSaveDialog(this.mainWindow!, {
              title: 'Export private key',
              defaultPath: `id_${key.type}_${key.name.replace(/[^\w.-]+/g, '_')}`,
            })
            if (result.canceled || !result.filePath) {
              return { success: false, error: 'Export cancelled' }
            }

            writePrivateKeyFile(result.filePath, pem)
            writeFileSync(`${result.filePath}.pub`, `${key.publicKey}\n`, 'utf8')
            return { success: true, data: { filePath: result.filePath } }
          }

          case 'keys:deploy': {
            const { keyId, profileId, sessionId, password } = request.data

            const key = this.db.getSshKey(keyId)
            if (!key) return { success: false, error: 'Key not found' }

            const profile = this.db.getProfile(profileId)
            if (!profile) return { success: false, error: 'Profile not found' }

            // Prefer an already-authenticated session so the user is not asked
            // for a password they have already supplied.
            if (sessionId) {
              const session = this.sshManager.getSession(sessionId)
              if (!session || session.status !== 'connected') {
                return { success: false, error: 'Session is not connected' }
              }
              const deployed = await installPublicKeyOnClient(session.client, key.publicKey)
              return deployed.success
                ? { success: true, data: deployed }
                : { success: false, error: deployed.error }
            }

            const resolvedPassword =
              password ?? (await keytar.getPassword(VAULT_SERVICE, `${profileId}:password`))
            if (!resolvedPassword) {
              return { success: false, error: 'A password is required to install the key' }
            }

            const target = resolveProfileVars(profile, this.sshManager.globalVariables())
            const route = await this.sshManager.openRoute(target, true)
            const deployed = await installPublicKeyViaPassword(
              target,
              resolvedPassword,
              key.publicKey,
              {
                connect: (client, config) =>
                  this.sshManager.connectVerified(
                    client,
                    { ...config, sock: route.sock },
                    { timeoutMs: 15000, hostId: route.hostId }
                  ),
                describeError: (client, error) => this.sshManager.connectError(client, error),
              }
            ).finally(() => route.close())
            return deployed.success
              ? { success: true, data: deployed }
              : { success: false, error: deployed.error }
          }

          // ---------------------------------------------------------- secrets
          case 'secrets:get':
            return {
              success: true,
              data: {
                password: await keytar.getPassword(request.data.service, request.data.account),
              },
            }

          case 'secrets:set':
            await keytar.setPassword(
              request.data.service,
              request.data.account,
              request.data.password
            )
            return { success: true, data: { success: true } }

          case 'secrets:delete':
            await keytar.deletePassword(request.data.service, request.data.account)
            return { success: true, data: { success: true } }

          // ------------------------------------------------- password manager
          // Names and notes only. There is deliberately no channel that returns
          // a value: a stored password is used by reference, never shown.
          case 'passwords:list':
            return { success: true, data: this.passwords.list() }

          case 'passwords:save': {
            const entry = await this.passwords.save(request.data)
            this.syncPasswordsSoon()
            return { success: true, data: entry }
          }

          case 'passwords:delete': {
            const removed = await this.passwords.remove(request.data.name)
            this.syncPasswordsSoon()
            return { success: true, data: { removed } }
          }

          // ----------------------------------------- cloud vault (1.8.3)
          // Passphrases and recovery codes come in; no secret value goes out.
          case 'vault:status':
            if (this.cloud.canReachServer() && this.vault.getStatus().exists === null) {
              try {
                await this.vault.check()
              } catch {
                // Reported through the cloud state's error.
              }
            }
            return { success: true, data: await this.passwordCloudStatus() }

          case 'vault:create':
            await this.vault.create(request.data.passphrase)
            // A failed first sync is shown in the panel; the vault action itself succeeded.
            await this.syncPasswordsNow().catch(() => undefined)
            return { success: true, data: await this.passwordCloudStatus() }

          case 'vault:unlock':
            await this.vault.unlock(request.data.passphrase)
            // A failed first sync is shown in the panel; the vault action itself succeeded.
            await this.syncPasswordsNow().catch(() => undefined)
            return { success: true, data: await this.passwordCloudStatus() }

          case 'vault:lock':
            this.vault.lock()
            return { success: true, data: await this.passwordCloudStatus() }

          case 'vault:change-passphrase':
            await this.vault.changePassphrase(request.data.current, request.data.next)
            return { success: true, data: await this.passwordCloudStatus() }

          case 'vault:recovery-start':
            await this.vault.startRecovery()
            return { success: true, data: { sent: true } }

          case 'vault:recovery-complete':
            await this.vault.completeRecovery(
              request.data.emailCode,
              request.data.totp,
              request.data.newPassphrase
            )
            // A failed first sync is shown in the panel; the vault action itself succeeded.
            await this.syncPasswordsNow().catch(() => undefined)
            return { success: true, data: await this.passwordCloudStatus() }

          case 'passwords:sync':
            await this.syncPasswordsNow()
            return { success: true, data: await this.passwordCloudStatus() }

          case 'passwords:profile-ref': {
            // Answers only "which entry", so the connection form can show the
            // pick. The stored text stays in this process.
            const stored = await keytar.getPassword(
              VAULT_SERVICE,
              `${request.data.profileId}:password`
            )
            return { success: true, data: { name: singleSecretRef(stored) } }
          }

          // ---------------------------------------------------------- dialogs
          case 'dialog:pick-directory': {
            const result = await dialog.showOpenDialog(this.mainWindow!, {
              properties: ['openDirectory', 'createDirectory'],
            })
            if (result.canceled || result.filePaths.length === 0) {
              return { success: false, error: 'Selection cancelled' }
            }
            return { success: true, data: { path: result.filePaths[0] } }
          }

          case 'dialog:pick-file': {
            const result = await dialog.showOpenDialog(this.mainWindow!, {
              properties: ['openFile'],
            })
            if (result.canceled || result.filePaths.length === 0) {
              return { success: false, error: 'Selection cancelled' }
            }
            const path = result.filePaths[0]
            // Callers want a text file (a key, a script); refuse anything big
            // enough to stall the IPC channel if the wrong file is picked.
            if (statSync(path).size > 1024 * 1024) {
              return { success: false, error: 'That file is larger than 1 MB.' }
            }
            return {
              success: true,
              data: { path, contents: readFileSync(path, 'utf8') },
            }
          }

          // -------------------------------------------------------- assistant
          case 'ai:ask': {
            const settings = this.aiSettings()
            const apiKey =
              settings.provider === 'ollama'
                ? ''
                : (await keytar.getPassword(VAULT_SERVICE, aiKeyAccount(settings.provider))) ?? ''

            // Streams over `ai-stream`; this resolves when the turn completes.
            const result = await this.assistant.ask(request.data, settings, apiKey)
            return { success: true, data: result }
          }

          case 'ai:cancel':
            return {
              success: true,
              data: { cancelled: this.assistant.cancel(request.data.requestId) },
            }

          case 'ai:get-settings':
            return { success: true, data: this.aiSettings() }

          case 'ai:save-settings': {
            const merged = AiSettingsSchema.parse({ ...this.aiSettings(), ...request.data })
            this.db.setSetting('assistant' as never, merged)
            return { success: true, data: merged }
          }

          case 'ai:set-key': {
            const { provider, apiKey } = request.data
            if (apiKey) {
              await keytar.setPassword(VAULT_SERVICE, aiKeyAccount(provider), apiKey)
            } else {
              await keytar.deletePassword(VAULT_SERVICE, aiKeyAccount(provider))
            }
            return { success: true, data: { saved: Boolean(apiKey) } }
          }

          case 'ai:key-status': {
            // Only whether a key exists — never the key itself.
            const status: Record<string, boolean> = {}
            for (const provider of ['anthropic', 'openai'] as const) {
              status[provider] = Boolean(
                await keytar.getPassword(VAULT_SERVICE, aiKeyAccount(provider))
              )
            }
            return { success: true, data: status }
          }

          case 'ai:list-models': {
            const settings = this.aiSettings()
            if (settings.provider !== 'ollama') {
              return { success: true, data: { models: [], note: 'Enumeration is Ollama only' } }
            }
            try {
              return { success: true, data: { models: await listOllamaModels(settings.baseUrl) } }
            } catch (error) {
              return {
                success: false,
                error: `Could not reach Ollama: ${
                  error instanceof Error ? error.message : error
                }`,
              }
            }
          }

          // ------------------------------------------------------------- tldr
          case 'tldr:status':
            return {
              success: true,
              data: { ...this.tldr.getStatus(), cacheBytes: this.tldr.getCacheSize() },
            }

          case 'tldr:lookup':
            return {
              success: true,
              data: this.tldr.lookup(request.data.command, request.data.platform),
            }

          case 'tldr:search':
            return {
              success: true,
              data: this.tldr.search(request.data.query, request.data.platform, request.data.limit),
            }

          case 'tldr:page': {
            const { command, platform, exact } = request.data
            const page =
              exact && isTldrPlatform(platform)
                ? this.tldr.getExactPage(command, platform)
                : this.tldr.getPage(command, platform)

            return {
              success: true,
              data: {
                page,
                related: page ? this.tldr.getRelated(page.command, platform) : [],
                platforms: this.tldr.getPlatforms(command),
              },
            }
          }

          case 'tldr:update':
            return { success: true, data: await this.tldr.update() }

          case 'tldr:rebuild':
            return { success: true, data: await this.tldr.rebuildIndex() }

          case 'tldr:clear':
            return { success: true, data: await this.tldr.clear() }

          /**
           * Runs a command the operator built in the tldr panel, on one session.
           *
           * Both safety properties live here rather than in the renderer,
           * because a renderer bug — a stale target, a panel that stayed open
           * while the operator switched tabs — is exactly what this guards
           * against:
           *
           *  - The command goes to the session named in the request and to no
           *    other. There is no broadcast path and no "active session"
           *    fallback: an unknown or disconnected id is refused, never
           *    quietly redirected to whatever happens to be in front.
           *  - Anything classified as destructive is refused until the caller
           *    states the operator was shown it and agreed.
           *
           * tldr is documentation, not a safety review — it documents `rm -rf`
           * as cheerfully as it documents `ls`.
           */
          case 'tldr:run': {
            const { sessionId, command, confirmedDestructive } = request.data
            const session = this.sshManager.getSession(sessionId)

            // The decision itself is a pure function so it can be tested
            // without a process, a connection or a UI — see tldr-run.ts.
            const decision = decideTldrRun({
              target: session
                ? { name: session.profile.name, status: session.status }
                : null,
              command,
              confirmedDestructive,
            })

            if (!decision.allow) {
              if (decision.kind === 'needs-confirmation') {
                return {
                  success: true,
                  data: { ran: false, requiresConfirmation: true, reasons: decision.reasons },
                }
              }
              return { success: false, error: decision.message }
            }

            await this.guard.before(sessionId, `"${command}"`)
            const sent = this.sshManager.sendToSession(sessionId, `${command}${ENTER}`)
            if (!sent) {
              return { success: false, error: 'The session did not accept the command.' }
            }

            console.log('[tldr] command executed', { sessionId, destructive: decision.destructive })
            this.logAudit({
              userMachine: this.userMachine,
              sessionId,
              profileId: session!.profile.id!,
              macroName: decision.destructive ? 'tldr (confirmed)' : 'tldr',
              commands: [command],
              result: 'success',
            })

            return { success: true, data: { ran: true, requiresConfirmation: false, reasons: [] } }
          }

          // ------------------------------------------------ SmartCom Cloud
          //
          // Nothing below returns a token. `cloud:status` is display data, and
          // the two billing channels return a URL that is opened in the system
          // browser — the app renders no payment form, ever.
          case 'cloud:status':
            return { success: true, data: this.cloud.getState() }

          case 'cloud:get-settings':
            return { success: true, data: this.cloudSettings() }

          case 'cloud:save-settings': {
            const previous = this.cloudSettings()
            const { enabled, baseUrl, deviceName } = request.data

            if (enabled !== undefined) this.db.setSetting('cloudEnabled', enabled)
            if (baseUrl !== undefined) this.db.setSetting('cloudBaseUrl', baseUrl.trim())
            if (deviceName !== undefined) this.db.setSetting('cloudDeviceName', deviceName.trim())

            const current = this.cloudSettings()

            // Changing the server is changing accounts, so the service rebinds
            // and reads whatever credential belongs to the new host. Turning
            // the feature on is the one moment it is worth reaching out
            // unprompted — the panel that follows would only do it anyway.
            if (current.baseUrl !== previous.baseUrl || current.enabled !== previous.enabled) {
              await this.cloud.initialize()

              if (current.enabled) void this.cloud.loadAccount()
            }

            return { success: true, data: current }
          }

          case 'cloud:sign-in': {
            const state = await this.cloud.signIn(
              request.data.email,
              request.data.password,
              request.data.code
            )

            // A two-factor challenge is an *unfinished* sign-in, not a failed
            // one. Reporting it as a failure is what broke this: `invoke`
            // throws on `success: false`, so the state carrying the challenge
            // never reached the renderer and the panel could only show the
            // message as an error — with no field to answer it.
            const challenged = isMfaChallenge(state.error.kind)

            // A sign-in is a security event on this machine, and the audit log
            // is where an operator looks for those. The address is recorded
            // because it names the account; the password is not touched, and
            // no token is written anywhere near this log.
            //
            // Written only once the sign-in resolves: a challenge is mid-flow,
            // and logging it would put a row in the audit log for every code
            // attempt rather than one for the sign-in.
            if (!challenged) {
              this.logAudit({
                userMachine: this.userMachine,
                sessionId: 'cloud',
                macroName: 'SmartCom Cloud sign-in',
                commands: [`sign-in ${request.data.email} → ${this.cloud.getState().baseUrl}`],
                result: state.signedIn ? 'success' : 'error',
                stderrSnippet: state.signedIn ? undefined : state.error.message,
              })
            }

            return state.signedIn || challenged
              ? { success: true, data: state }
              : { success: false, error: state.error.message || 'Sign-in failed.' }
          }

          case 'cloud:sign-out':
            // The vault key belongs to the account being signed out of.
            this.vault.lock()
            return { success: true, data: await this.cloud.signOut(request.data.everywhere) }

          case 'cloud:refresh':
            return { success: true, data: await this.cloud.loadAccount() }

          case 'cloud:devices':
            return { success: true, data: { devices: await this.cloud.listDevices() } }

          case 'cloud:rename-device': {
            const device = await this.cloud.renameDevice(request.data.deviceId, request.data.name)
            return device
              ? { success: true, data: device }
              : { success: false, error: this.cloud.getState().error.message || 'Rename failed.' }
          }

          case 'cloud:revoke-device': {
            const revoked = await this.cloud.revokeDevice(request.data.deviceId)
            return revoked
              ? { success: true, data: { revoked } }
              : { success: false, error: this.cloud.getState().error.message || 'Revoke failed.' }
          }

          case 'cloud:checkout': {
            const url = await this.cloud.checkoutUrl(request.data.plan)
            if (!url) {
              return {
                success: false,
                error: this.cloud.getState().error.message || 'Could not start checkout.',
              }
            }

            await shell.openExternal(url)
            return { success: true, data: { opened: true } }
          }

          case 'cloud:portal': {
            const url = await this.cloud.portalUrl()
            if (!url) {
              return {
                success: false,
                error: this.cloud.getState().error.message || 'Could not open the billing portal.',
              }
            }

            await shell.openExternal(url)
            return { success: true, data: { opened: true } }
          }

          case 'cloud:open-signup':
            await shell.openExternal(this.cloud.signupUrl())
            return { success: true, data: { opened: true } }

          case 'cloud:sync-status':
            return { success: true, data: this.sync.getStatus() }

          case 'cloud:sync-now': {
            const status = await this.sync.syncNow()
            return status.lastError
              ? { success: false, error: status.lastError }
              : { success: true, data: status }
          }

          case 'cloud:sync-everything': {
            const queued = this.db.markEverythingDirty()
            const status = await this.sync.syncNow()
            return { success: true, data: { queued, status } }
          }

          // ------------------------------------------------- detached windows
          case 'windows:detach': {
            const info = await this.windows.detach(request.data.sessionIds)
            return { success: true, data: info }
          }

          case 'windows:list':
            return {
              success: true,
              data: { windows: this.windows.list(), placement: this.windows.placement() },
            }

          case 'windows:reattach':
            return {
              success: true,
              data: { reattached: this.windows.reattach(request.data.windowId) },
            }

          case 'windows:popout-buttons': {
            const windowId = await this.windows.popOutButtons(request.data.setIds)
            return { success: true, data: { windowId } }
          }

          case 'windows:active-session':
            return { success: true, data: { activeSessionId: this.windows.getActiveSessionId() } }

          case 'windows:set-active-session':
            this.windows.setActiveSession(request.data.sessionId)
            return { success: true, data: { activeSessionId: this.windows.getActiveSessionId() } }

          // -------------------------------------------------------- clipboard
          case 'clipboard:write':
            clipboard.writeText(request.data.text)
            return { success: true, data: { written: request.data.text.length } }

          case 'clipboard:read':
            return { success: true, data: { text: clipboard.readText() } }

          // ---------------------------------------------------------- updates
          case 'updates:status':
            return { success: true, data: this.updates.getStatus() }

          case 'updates:check':
            return { success: true, data: await this.updates.check(request.data ?? {}) }

          case 'updates:download':
            return { success: true, data: await this.updates.download() }

          case 'updates:install':
            this.updates.install()
            return { success: true, data: { installing: true } }

          case 'updates:open-releases':
            await this.updates.openReleasesPage()
            return { success: true, data: { opened: true } }

          // -------------------------------------------------------------- app
          case 'app:get-version':
            return { success: true, data: { version: app.getVersion() } }

          case 'app:get-info': {
            const settings = this.db.getAllSettings()
            return {
              success: true,
              data: {
                name: APP_NAME,
                version: app.getVersion(),
                electron: process.versions.electron,
                chrome: process.versions.chrome,
                node: process.versions.node,
                v8: process.versions.v8,
                platform: process.platform,
                arch: process.arch,
                packaged: app.isPackaged,
                userMachine: this.userMachine,
                dataDirectory: app.getPath('userData'),
                databasePath: this.db.getDatabasePath(),
                logDirectory:
                  settings.sessionLogDir || join(app.getPath('userData'), 'session-logs'),
                encryptionAvailable: getKeychainManager().isEncryptionAvailable(),
                encryptionBackend: getKeychainManager().describeBackend(),
                // What this startup did to the data, so an upgrade that goes
                // wrong can be traced — and the snapshot found — from the UI.
                ...this.db.getUpgradeInfo(),
                packageKind: packageKind(),
                repositoryUrl: REPOSITORY_URL,
              },
            }
          }

          case 'app:open-path': {
            const error = await shell.openPath(request.data.path)
            // openPath resolves with a message string on failure, '' on success.
            return error ? { success: false, error } : { success: true, data: {} }
          }

          case 'app:open-external': {
            // Restricted to web URLs so a crafted link cannot launch a local
            // handler (file:, smartcom:, etc).
            const { protocol } = new URL(request.data.url)
            if (protocol !== 'https:' && protocol !== 'http:') {
              return { success: false, error: 'Only http(s) links can be opened' }
            }
            await shell.openExternal(request.data.url)
            return { success: true, data: {} }
          }

          case 'app:quit':
            app.quit()
            return { success: true, data: {} }

          default:
            return { success: false, error: 'Unknown channel' }
        }
      } catch (error) {
        console.error('IPC Error:', error)
        return {
          success: false,
          error: error instanceof Error ? error.message : 'Unknown error',
        }
      }
    })
  }

  private exportToCsv(logs: Record<string, unknown>[]): string {
    if (logs.length === 0) return ''

    const headers = Object.keys(logs[0])
    const escape = (value: unknown): string => {
      const text = Array.isArray(value)
        ? value.join('; ')
        : value && typeof value === 'object'
          ? JSON.stringify(value)
          : String(value ?? '')
      return `"${text.replace(/"/g, '""')}"`
    }

    return [
      headers.join(','),
      ...logs.map((log) => headers.map((header) => escape(log[header])).join(',')),
    ].join('\n')
  }
}

declare global {
  const MAIN_WINDOW_VITE_DEV_SERVER_URL: string | undefined
  const MAIN_WINDOW_VITE_NAME: string | undefined
}

new SmartcomRevisitedApp()
