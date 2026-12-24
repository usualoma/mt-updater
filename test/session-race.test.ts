import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Session, shownTrustOf, warningIdOf, type ConnectInput, type PendingTrust, type ShownTrust } from '../src/app/session.js'
import { peerKeyOf, Store } from '../src/app/store.js'
import type { RemoteFs } from '../src/core/remote-fs.js'
import type { RemoteLayout } from '../src/core/remote-path.js'
import { ConnectError } from '../src/remote/errors.js'
import type { ConnectionConfig, SftpConfig } from '../src/remote/index.js'
import { checksumsOf, makeTempDir, makeZip, mtFiles, underDirectory, type FixtureFile } from './support/fixtures.js'
import { install } from './support/install.js'
import { MemoryRemoteFs } from './support/memory-remote-fs.js'

const PASSWORD = 'correct horse battery staple'
/** 利用者に見せて、確かめてもらうフィンガープリント */
const REAL = `SHA256:${'r'.repeat(43)}`
/** 古い試行に、後から示されるフィンガープリント */
const OTHER = `SHA256:${'x'.repeat(43)}`
const HOST = 'mt.example.com'
const HOST_A = 'a.example.com'
const HOST_B = 'b.example.com'
const layout: RemoteLayout = { mtDir: '/home/mt/www/cgi-bin/mt', staticDir: '/home/mt/www/mt-static' }

const oldFiles = (): FixtureFile[] => mtFiles('9.9.8')
const newFiles = (): FixtureFile[] => [
  ...mtFiles('9.9.9'),
  { path: 'mt-new.cgi', data: '#!/usr/bin/perl\n# new\n', mode: 0o755 },
]

/** 止めてある接続の試行。テストから、結果と、それが届く時点を決める。 */
interface HeldAttempt {
  config: ConnectionConfig
  resolve: (fs: RemoteFs) => void
  reject: (error: Error) => void
}

let dir: string
let cleanup: () => Promise<void>
let store: Store
let session: Session
/** 接続の呼び出し。呼ばれた順 */
let attempts: HeldAttempt[]

/** 偽の接続。呼ばれるたびに、結果を決めないまま止めておく。 */
function heldConnect(config: ConnectionConfig): Promise<RemoteFs> {
  return new Promise((resolve, reject) => {
    attempts.push({ config, resolve, reject })
  })
}

/** `count` 回目の接続の呼び出しが届くのを待って、それを返す。 */
async function attempt(count: number): Promise<HeldAttempt> {
  await vi.waitFor(() => expect(attempts.length).toBeGreaterThanOrEqual(count))
  return attempts[count - 1] as HeldAttempt
}

const inputFor = (host: string): ConnectInput => ({
  protocol: 'sftp',
  host,
  username: 'mt',
  authType: 'password',
  password: PASSWORD,
})

/** いま承認画面に出ている内容（承認のフォームが送り返すもの）。 */
const shown = (): ShownTrust => shownTrustOf(session.pendingTrust as PendingTrust)

const unknownKey = (fingerprint: string): ConnectError =>
  new ConnectError('HOST_KEY_UNKNOWN', '未承認', { fingerprint, keyType: 'ssh-ed25519' })

/** MT を設置した、偽の接続先。 */
function server(home = '/home/mt'): MemoryRemoteFs {
  const fs = new MemoryRemoteFs()
  fs.homeDirectory = async () => home
  install(fs, layout, oldFiles())
  return fs
}

const closed = (fs: MemoryRemoteFs): boolean => fs.operations.some((operation) => operation.op === 'close')

/** ホスト鍵を承認済みにして、接続がそのまま通るようにする。 */
async function trust(...hosts: string[]): Promise<void> {
  for (const host of hosts) {
    await store.trust({ protocol: 'sftp', host, port: 22 }, { fingerprint: REAL, approvedAt: new Date().toISOString() })
  }
}

async function trustedFingerprintOf(host: string): Promise<string | undefined> {
  return (await store.loadConfig()).trusted[peerKeyOf({ protocol: 'sftp', host, port: 22 })]?.fingerprint
}

/** 新しいパッケージを作って、アップロードされたファイルとして渡せる形で返す。 */
async function newPackageInput(): Promise<{ path: string; fileName: string }> {
  const fileName = 'MT-9.9.9.zip'
  const path = join(dir, fileName)
  const files = newFiles()
  await makeZip(path, underDirectory('MT-9.9.9', [...files, { path: 'CHECKSUMS', data: checksumsOf(files) }]))
  return { path, fileName }
}

/** 接続して、完了するまで待つ。 */
async function connectTo(host: string, fs: MemoryRemoteFs): Promise<void> {
  const connecting = session.connect(inputFor(host))
  ;(await attempt(attempts.length + 1)).resolve(fs)
  await connecting
}

/** 確認画面の注意を、すべて確かめたことにする。 */
const acknowledged = (): Set<string> => new Set((session.prepared?.warnings ?? []).map(warningIdOf))

/**
 * `target` の `name` の呼び出しを、`release` を呼ぶまで止める（`when` が偽の呼び出しは、止めずに通す）。
 * 止まっている呼び出しがあるかは、`reached` で分かる。
 */
function hold<Name extends string>(
  target: Record<Name, (...args: never[]) => Promise<unknown>>,
  name: Name,
  when: () => boolean = () => true,
): { reached: boolean; release: () => void } {
  const original = target[name].bind(target) as (...args: unknown[]) => Promise<unknown>
  let open: () => void = () => undefined
  const gate = new Promise<void>((resolve) => (open = resolve))
  const held = { reached: false, release: () => open() }
  target[name] = (async (...args: unknown[]) => {
    if (when()) {
      held.reached = true
      await gate
    }
    return original(...args)
  }) as (typeof target)[Name]
  return held
}

beforeEach(async () => {
  ;({ dir, cleanup } = await makeTempDir())
  store = new Store(join(dir, 'home'))
  attempts = []
  session = new Session({ store, connect: heldConnect, retryDelayMs: 0 })
})
afterEach(async () => {
  await session.dispose()
  await cleanup()
})

describe('接続の試行が重なったときの、承認待ちのフィンガープリント', () => {
  /** 1 回目の試行を止めたまま、2 回目の試行で承認画面まで進める。 */
  async function trustScreenWithStaleAttempt(): Promise<{ first: Promise<void>; stale: HeldAttempt }> {
    const first = session.connect(inputFor(HOST))
    const stale = await attempt(1)
    const second = session.connect(inputFor(HOST))
    ;(await attempt(2)).reject(unknownKey(REAL))
    await second
    expect(session.step).toBe('trust')
    expect(session.pendingTrust?.fingerprint).toBe(REAL)
    return { first, stale }
  }

  it('古い試行に後から示されたフィンガープリントは、承認待ちのフィンガープリントを置き換えず、保存もされない', async () => {
    const { first, stale } = await trustScreenWithStaleAttempt()

    stale.reject(unknownKey(OTHER))
    await first
    expect(session.step).toBe('trust')
    expect(session.pendingTrust?.fingerprint).toBe(REAL)

    const approving = session.approveTrust(shown())
    const approved = await attempt(3)
    expect((approved.config as SftpConfig).trustedHostKey).toBe(REAL)
    const fs = server()
    approved.resolve(fs)
    await approving
    expect(await trustedFingerprintOf(HOST)).toBe(REAL)
    expect(session.destination?.host).toBe(HOST)
  })

  it('古い試行の失敗は、承認待ちを取り消さず、エラーにもならない', async () => {
    const { first, stale } = await trustScreenWithStaleAttempt()

    stale.reject(new ConnectError('UNREACHABLE', 'サーバーに接続できません'))
    await expect(first).resolves.toBeUndefined()
    expect(session.step).toBe('trust')
    expect(session.pendingTrust?.fingerprint).toBe(REAL)
  })

  it('古い試行の成功は、承認待ちを飛ばして接続済みにしない', async () => {
    const { first, stale } = await trustScreenWithStaleAttempt()

    const fs = server()
    stale.resolve(fs)
    await first
    expect(session.step).toBe('trust')
    expect(session.pendingTrust?.fingerprint).toBe(REAL)
    expect(session.destination).toBeUndefined()
    expect(closed(fs)).toBe(true)
  })

  it('承認待ちを取り消した後で届いたフィンガープリントは、承認画面を出し直さない', async () => {
    const connecting = session.connect(inputFor(HOST))
    const held = await attempt(1)
    session.cancelTrust()

    held.reject(unknownKey(OTHER))
    await connecting
    expect(session.step).toBe('connect')
    expect(session.pendingTrust).toBeUndefined()
  })

  it('承認した後、接続が済む前に取り消したら、その接続は使わずに閉じる', async () => {
    const connecting = session.connect(inputFor(HOST))
    ;(await attempt(1)).reject(unknownKey(REAL))
    await connecting

    const approving = session.approveTrust(shown())
    const approved = await attempt(2)
    session.cancelTrust()
    const fs = server()
    approved.resolve(fs)
    await approving
    expect(session.step).toBe('connect')
    expect(session.destination).toBeUndefined()
    expect(closed(fs)).toBe(true)
  })

  it('承認して接続した直後の調べのあいだに取り消したら、その接続は閉じる', async () => {
    const connecting = session.connect(inputFor(HOST))
    ;(await attempt(1)).reject(unknownKey(REAL))
    await connecting

    const fs = server()
    let releaseHome: (home: string) => void = () => undefined
    let askedHome = false
    fs.homeDirectory = () =>
      new Promise((resolve) => {
        askedHome = true
        releaseHome = resolve
      })
    const approving = session.approveTrust(shown())
    ;(await attempt(2)).resolve(fs)
    await vi.waitFor(() => expect(askedHome).toBe(true))
    session.cancelTrust()
    releaseHome('/home/mt')
    await approving
    expect(session.step).toBe('connect')
    expect(session.destination).toBeUndefined()
    expect(closed(fs)).toBe(true)
  })

  it('承認を続けて 2 回受け取っても、使う接続は後のほうだけで、先のほうは閉じる', async () => {
    const connecting = session.connect(inputFor(HOST))
    ;(await attempt(1)).reject(unknownKey(REAL))
    await connecting

    const once = session.approveTrust(shown())
    const earlier = await attempt(2)
    const twice = session.approveTrust(shown())
    const later = await attempt(3)
    const [fs1, fs2] = [server(), server()]
    later.resolve(fs2)
    await twice
    earlier.resolve(fs1)
    await once
    expect(session.destination?.host).toBe(HOST)
    expect(closed(fs1)).toBe(true)
    expect(closed(fs2)).toBe(false)
  })
})

describe('接続の試行が重なったときの、現在の接続', () => {
  beforeEach(() => trust(HOST_A, HOST_B))

  /** A への接続を止めたまま、B に接続する。 */
  async function connectedToBWhileAIsPending(
    fsB: MemoryRemoteFs,
  ): Promise<{ toA: Promise<void>; stale: HeldAttempt }> {
    const toA = session.connect(inputFor(HOST_A))
    const stale = await attempt(1)
    const toB = session.connect(inputFor(HOST_B))
    ;(await attempt(2)).resolve(fsB)
    await toB
    expect(session.destination?.host).toBe(HOST_B)
    return { toA, stale }
  }

  it('遅れて完了した古い接続は、現在の接続を差し替えず、閉じられる', async () => {
    const [fsA, fsB] = [server('/home/a'), server('/home/b')]
    fsA.put('/home/a/readme.txt', 'a\n')
    fsB.put('/home/b/readme.txt', 'b\n')
    const { toA, stale } = await connectedToBWhileAIsPending(fsB)
    expect(session.browse?.path).toBe('/home/b')

    stale.resolve(fsA)
    await toA
    expect(session.destination?.host).toBe(HOST_B)
    expect(session.step).toBe('location')
    expect(session.browse?.path).toBe('/home/b')
    expect(closed(fsA)).toBe(true)
    expect(closed(fsB)).toBe(false)
  })

  it('B 向けに確認した更新は、遅れて接続が完了した A には実行されない', async () => {
    const [fsA, fsB] = [server(), server()]
    const { toA, stale } = await connectedToBWhileAIsPending(fsB)

    await session.chooseLocation(layout.mtDir)
    await session.selectPackages({ newPackage: await newPackageInput(), staticDir: layout.staticDir })
    expect(session.step).toBe('confirm')

    const before = fsA.snapshot()
    stale.resolve(fsA)
    await toA
    // ここで止めずに、〔開始〕を押した結果まで確かめる。
    expect.soft(session.destination?.host).toBe(HOST_B)
    expect.soft(session.step).toBe('confirm')

    await session.startUpdate(acknowledged())
    await session.settled()
    expect(session.job?.status).toBe('completed')
    expect(fsA.snapshot()).toEqual(before)
    expect(fsB.has(`${layout.mtDir}/mt-new.cgi`)).toBe(true)
  })

  it('古い試行の失敗は、現在の接続を切らず、エラーにもならない', async () => {
    const fsB = server()
    const { toA, stale } = await connectedToBWhileAIsPending(fsB)

    stale.reject(new ConnectError('UNREACHABLE', 'サーバーに接続できません'))
    await expect(toA).resolves.toBeUndefined()
    expect(session.destination?.host).toBe(HOST_B)
    expect(session.step).toBe('location')
    expect(closed(fsB)).toBe(false)
  })

  it('切断した後で完了した接続は、使わずに閉じる', async () => {
    const connecting = session.connect(inputFor(HOST_A))
    const held = await attempt(1)
    await session.disconnect()

    const fs = server()
    held.resolve(fs)
    await connecting
    expect(session.step).toBe('connect')
    expect(session.destination).toBeUndefined()
    expect(closed(fs)).toBe(true)
  })

  it('接続した直後の調べが済む前に別の接続先につないだら、古いほうは画面の状態を書き換えない', async () => {
    const [fsA, fsB] = [server('/home/a'), server('/home/b')]
    let releaseHome: (home: string) => void = () => undefined
    let askedHome = false
    fsA.homeDirectory = () =>
      new Promise((resolve) => {
        askedHome = true
        releaseHome = resolve
      })

    const toA = session.connect(inputFor(HOST_A))
    ;(await attempt(1)).resolve(fsA)
    await vi.waitFor(() => expect(askedHome).toBe(true))
    const toB = session.connect(inputFor(HOST_B))
    ;(await attempt(2)).resolve(fsB)
    await toB
    expect(session.browse?.path).toBe('/home/b')

    releaseHome('/home/a')
    await toA
    expect(session.destination?.host).toBe(HOST_B)
    expect(session.browse?.path).toBe('/home/b')
    expect(closed(fsA)).toBe(true)
    expect(closed(fsB)).toBe(false)
  })

  it('終了した後で完了した接続は、閉じる', async () => {
    const connecting = session.connect(inputFor(HOST_A))
    const held = await attempt(1)
    await session.dispose()

    const fs = server()
    held.resolve(fs)
    await connecting
    expect(session.destination).toBeUndefined()
    expect(closed(fs)).toBe(true)
  })
})

describe('操作の途中で接続先が替わったとき', () => {
  beforeEach(() => trust(HOST_A, HOST_B))

  it('B で場所を調べている途中に A へつなぎ直したら、B で調べた場所を A のものにしない', async () => {
    const [fsA, fsB] = [server(), server()]
    await connectTo(HOST_B, fsB)

    const held = hold(fsB, 'stat')
    const choosing = session.chooseLocation(layout.mtDir)
    await vi.waitFor(() => expect(held.reached).toBe(true))
    await connectTo(HOST_A, fsA)
    held.release()
    await expect(choosing).resolves.toBeUndefined()
    expect(session.destination?.host).toBe(HOST_A)
    expect(session.step).toBe('location')
    expect(session.location).toBeUndefined()
  })

  it('B で更新の内容を調べている途中に A へつなぎ直したら、B 向けの内容を確認画面に出さない', async () => {
    const [fsA, fsB] = [server(), server()]
    await connectTo(HOST_B, fsB)
    await session.chooseLocation(layout.mtDir)

    const held = hold(fsB, 'stat')
    const selecting = session.selectPackages({ newPackage: await newPackageInput(), staticDir: layout.staticDir })
    await vi.waitFor(() => expect(held.reached).toBe(true))
    await connectTo(HOST_A, fsA)
    await session.chooseLocation(layout.mtDir)
    held.release()
    await expect(selecting).resolves.toBeUndefined()
    expect(session.destination?.host).toBe(HOST_A)
    expect(session.step).toBe('package')
    expect(session.prepared).toBeUndefined()
    expect(session.staticDir).toBeUndefined()

    // 〔開始〕を受け取っても、B 向けの内容は A に実行されない。
    const before = fsA.snapshot()
    await expect(session.startUpdate(new Set())).rejects.toThrow()
    expect(fsA.snapshot()).toEqual(before)
  })

  it('B で更新の内容を調べている途中に A へつなぎ直したら、B での失敗は伝えない', async () => {
    const [fsA, fsB] = [server(), server()]
    await connectTo(HOST_B, fsB)
    await session.chooseLocation(layout.mtDir)

    const held = hold(fsB, 'stat')
    const selecting = session.selectPackages({ newPackage: await newPackageInput(), staticDir: layout.staticDir })
    await vi.waitFor(() => expect(held.reached).toBe(true))
    await connectTo(HOST_A, fsA)
    // 切断された接続での操作は、失敗する。
    fsB.failWith = () => new Error('接続が切れました')
    held.release()
    await expect(selecting).resolves.toBeUndefined()
    expect(session.destination?.host).toBe(HOST_A)
    expect(session.step).toBe('location')
    expect(session.staticDirNeeded).toBeUndefined()
  })

  it('B の復元を選んでいる途中に A へつなぎ直したら、B の実行記録を A の復元対象にしない', async () => {
    const fsB = server()
    // A でも同じ場所を選んだことがある（つなぐと、そのままパッケージの画面に進む）。
    await connectTo(HOST_A, server())
    await session.chooseLocation(layout.mtDir)
    await connectTo(HOST_B, fsB)
    await session.chooseLocation(layout.mtDir)
    await session.selectPackages({ newPackage: await newPackageInput(), staticDir: layout.staticDir })
    await session.startUpdate(acknowledged())
    await session.settled()
    expect(session.job?.status).toBe('completed')
    const runId = session.job?.runId as string

    const held = hold(store, 'findRun')
    const requesting = session.requestRestore(runId)
    await vi.waitFor(() => expect(held.reached).toBe(true))
    await connectTo(HOST_A, server())
    expect(session.step).toBe('package')
    held.release()
    await expect(requesting).resolves.toBeUndefined()
    expect(session.destination?.host).toBe(HOST_A)
    expect(session.step).toBe('package')
    expect(session.restoreTarget).toBeUndefined()
  })

  it('B の更新が終わった直後の調べの途中に A へつなぎ直したら、B のバージョンを A のものにしない', async () => {
    const [fsA, fsB] = [server(), server()]
    await connectTo(HOST_B, fsB)
    await session.chooseLocation(layout.mtDir)
    await session.selectPackages({ newPackage: await newPackageInput(), staticDir: layout.staticDir })

    const held = hold(fsB, 'stat', () => session.job?.status === 'completed')
    await session.startUpdate(acknowledged())
    await vi.waitFor(() => expect(held.reached).toBe(true))
    await connectTo(HOST_A, fsA)
    expect(session.location).toBeUndefined()
    held.release()
    await session.settled()
    expect(session.destination?.host).toBe(HOST_A)
    expect(session.location).toBeUndefined()
  })
})
