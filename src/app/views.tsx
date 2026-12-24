import type { Child, FC } from 'hono/jsx'
import type { UpdateWarning } from '../core/prepare-update.js'
import { remoteDirname } from '../core/remote-path.js'
import { restoreBlockerOf } from '../core/restore-update.js'
import type { RunRecord } from '../core/run-record.js'
import { clientScript, enterScriptOf, styles } from './assets.js'
import { m } from './messages.js'
import {
  shownTrustOf,
  warningIdOf,
  type Browse,
  type Job,
  type JobSnapshot,
  type Location,
  type PendingTrust,
  type SelectedPackage,
  type Session,
} from './session.js'
import { profileIdOf, type Destination, type Profile, type StoredRun } from './store.js'

const destinationLabel = (destination: Destination): string => profileIdOf(destination)

const dateLabel = (iso: string): string =>
  new Date(iso).toLocaleString('ja-JP', { dateStyle: 'medium', timeStyle: 'short' })

/*
 * フォームの送信先とリンクは、相対パスで書く（`action="connect"`）。画面は、起動のたびに変わる
 * 経路（`/s/<乱数>/`）で表示するので、`/` で始めると、その経路の外（Cookie が付かない場所）を指す。
 */

interface PageProps {
  nonce: string
  /** この起動を見分ける値（画面のスクリプトが、つないだ相手を確かめるのに使う） */
  instance: string
  /** 手順の何番目か（0 始まり）。手順の外の画面では undefined。 */
  stepIndex?: number | undefined
  destination?: Destination | undefined
  /** 切断・終了のボタンを出すか（処理の実行中は出さない） */
  controls?: boolean
  error?: string | undefined
  children?: Child
}

export const Page: FC<PageProps> = ({ nonce, instance, stepIndex, destination, controls = true, error, children }) => (
  <html lang="ja" data-instance={instance}>
    <head>
      <meta charset="utf-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1" />
      <title>{m.app.title}</title>
      <style nonce={nonce} dangerouslySetInnerHTML={{ __html: styles }} />
    </head>
    <body>
      <header class="top">
        <h1>{m.app.title}</h1>
        {destination && <span class="where">{m.app.connectedTo(destinationLabel(destination))}</span>}
        {controls && destination && (
          <form method="post" action="disconnect">
            <button class="small">{m.app.disconnect}</button>
          </form>
        )}
        {controls && (
          <form method="post" action="quit">
            <button class="small">{m.app.quit}</button>
          </form>
        )}
      </header>
      <main>
        <p class="notice">{m.app.unofficial}</p>
        {stepIndex !== undefined && (
          <ol class="steps">
            {m.steps.map((label, index) => (
              <li
                class={index === stepIndex ? 'current' : index < stepIndex ? 'done' : ''}
                aria-current={index === stepIndex ? 'step' : undefined}
              >
                {label}
              </li>
            ))}
          </ol>
        )}
        {error && (
          <div class="alert error" role="alert">
            {error}
          </div>
        )}
        {children}
      </main>
      <script nonce={nonce} dangerouslySetInnerHTML={{ __html: clientScript }} />
    </body>
  </html>
)

export const MessagePage: FC<{ nonce: string; heading: string; detail?: string }> = ({ nonce, heading, detail }) => (
  <html lang="ja">
    <head>
      <meta charset="utf-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1" />
      <title>{m.app.title}</title>
      <style nonce={nonce} dangerouslySetInnerHTML={{ __html: styles }} />
    </head>
    <body>
      <header class="top">
        <h1>{m.app.title}</h1>
      </header>
      <main>
        <p class="notice">{m.app.unofficial}</p>
        <section class="panel">
          <h2>{heading}</h2>
          {detail && <p class="lead">{detail}</p>}
        </section>
      </main>
    </body>
  </html>
)

/**
 * 合い言葉を受け取った直後に出す画面。すぐに、合い言葉の無い URL（`home`）に移る。
 * 履歴を置き換えて移るので、合い言葉の入った URL は「戻る」でも現れない。
 *
 * 移る前に、同じポートで以前に動いていたサーバーがブラウザーに残した Service Worker の登録を外す。
 * 残っていると、この先の要求がすべてそこを通る。
 */
export const EnterPage: FC<{ nonce: string; home: string }> = ({ nonce, home }) => (
  <html lang="ja">
    <head>
      <meta charset="utf-8" />
      <script nonce={nonce} dangerouslySetInnerHTML={{ __html: enterScriptOf(home) }} />
      {/* スクリプトが動かないブラウザーでも移れるようにする。 */}
      <noscript>
        <meta http-equiv="refresh" content={`0;url=${home}`} />
      </noscript>
      <title>{m.app.title}</title>
    </head>
    <body>
      <p>
        <a href={home}>{m.app.launchLink}</a>
      </p>
    </body>
  </html>
)

// ---- 接続 ----

export const ConnectView: FC<{ draft: Partial<Profile> | undefined; profiles: Profile[] }> = ({ draft, profiles }) => {
  const protocol = draft?.protocol ?? 'sftp'
  const authType = draft?.authType ?? 'password'
  const text = m.connect
  return (
    <>
      {profiles.length > 0 && (
        <section class="panel">
          <h3>{text.saved}</h3>
          <table>
            <tbody>
              {profiles.map((profile, index) => (
                <tr>
                  <td>
                    <span class="mono">{destinationLabel(profile)}</span>
                    {profile.mtDir && (
                      <>
                        {' '}
                        <span class="note mono">{profile.mtDir}</span>
                      </>
                    )}
                  </td>
                  <td>
                    <form method="get" action="./">
                      <input type="hidden" name="profile" value={String(index)} />
                      <button class="small">{text.savedUse}</button>
                    </form>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}
      <section class="panel">
        <h2>{text.heading}</h2>
        <p class="lead">{text.lead}</p>
        <form method="post" action="connect" autocomplete="off">
          <div class="field">
            <span class="label">{text.protocol}</span>
            <div class="choices">
              <label>
                <input type="radio" name="protocol" id="protocol-sftp" value="sftp" checked={protocol === 'sftp'} />
                {text.sftp}
              </label>
              <label>
                <input type="radio" name="protocol" id="protocol-ftps" value="ftps" checked={protocol === 'ftps'} />
                {text.ftps}
              </label>
            </div>
            <p class="help">{text.plainFtpNote}</p>
          </div>
          <div class="field">
            <label for="host">{text.host}</label>
            <input type="text" id="host" name="host" value={draft?.host ?? ''} required spellcheck={false} />
          </div>
          <div class="field">
            <label for="username">{text.username}</label>
            <input type="text" id="username" name="username" value={draft?.username ?? ''} required spellcheck={false} />
          </div>
          <div class="field only-sftp">
            <span class="label">{text.authType}</span>
            <div class="choices">
              <label>
                <input type="radio" name="authType" id="auth-password" value="password" checked={authType === 'password'} />
                {text.authPassword}
              </label>
              <label>
                <input type="radio" name="authType" id="auth-key" value="key" checked={authType === 'key'} />
                {text.authKey}
              </label>
              <label>
                <input type="radio" name="authType" id="auth-agent" value="agent" checked={authType === 'agent'} />
                {text.authAgent}
              </label>
            </div>
          </div>
          <div class="field needs-password">
            <label for="password">{text.password}</label>
            <input type="password" id="password" name="password" autocomplete="off" />
          </div>
          <div class="field needs-key">
            <label for="keyPath">{text.keyPath}</label>
            <input type="text" id="keyPath" name="keyPath" value={draft?.keyPath ?? ''} spellcheck={false} />
            <p class="help">{text.keyPathHelp}</p>
          </div>
          <div class="field needs-key">
            <label for="passphrase">{text.passphrase}</label>
            <input type="password" id="passphrase" name="passphrase" autocomplete="off" />
            <p class="help">{text.passphraseHelp}</p>
          </div>
          <div class="field only-ftps">
            <label class="check">
              <input type="checkbox" name="implicit" value="1" checked={draft?.implicit === true} />
              {text.implicit}
            </label>
          </div>
          <details open={draft?.concurrency !== undefined || isCustomPort(draft)}>
            <summary>{text.advanced}</summary>
            <div class="field">
              <label for="port">{text.port}</label>
              <input
                type="number"
                id="port"
                name="port"
                min="1"
                max="65535"
                value={isCustomPort(draft) ? String(draft?.port) : ''}
              />
              <p class="help">{text.portHelp}</p>
            </div>
            <div class="field">
              <label for="concurrency">{text.concurrency}</label>
              <input
                type="number"
                id="concurrency"
                name="concurrency"
                min="1"
                max="8"
                value={draft?.concurrency === undefined ? '' : String(draft.concurrency)}
              />
              <p class="help">{text.concurrencyHelp}</p>
            </div>
          </details>
          <p class="help">{text.secretsNote}</p>
          {/* 保存を止める指定（autocomplete="off"）は、ブラウザーが従うとは限らない。 */}
          <p class="help">{text.browserSaveNote}</p>
          <div class="actions">
            <button class="primary" data-busy={text.submitBusy}>
              {text.submit}
            </button>
          </div>
        </form>
      </section>
    </>
  )
}

function isCustomPort(draft: Partial<Profile> | undefined): boolean {
  if (!draft?.port || !draft.protocol) return false
  const standard = draft.protocol === 'sftp' ? 22 : draft.implicit ? 990 : 21
  return draft.port !== standard
}

/** 画面に出した接続先とフィンガープリント。フォームと一緒に送り返し、承認待ちが入れ替わっていないかを確かめてもらう。 */
const ShownTrustFields: FC<{ pending: PendingTrust }> = ({ pending }) => {
  const shown = shownTrustOf(pending)
  return (
    <>
      <input type="hidden" name="destination" value={shown.destination} />
      <input type="hidden" name="fingerprint" value={shown.fingerprint} />
    </>
  )
}

export const TrustView: FC<{ pending: PendingTrust }> = ({ pending }) => {
  const text = m.trust
  const isHostKey = pending.kind === 'hostKey'
  const server = `${pending.destination.host}:${pending.destination.port}`

  if (pending.expected !== undefined) {
    return (
      <section class="panel">
        <h2>{isHostKey ? text.changedHostKeyHeading : text.changedCertificateHeading}</h2>
        <div class="alert error">{text.changedLead}</div>
        <dl class="facts">
          <dt>{text.server}</dt>
          <dd class="mono">{server}</dd>
          <dt>{text.expected}</dt>
          <dd>
            <code class="fingerprint">{pending.expected}</code>
          </dd>
          <dt>{text.presented}</dt>
          <dd>
            <code class="fingerprint">{pending.fingerprint}</code>
          </dd>
        </dl>
        <form method="post" action="trust/forget">
          <ShownTrustFields pending={pending} />
          <label class="check">
            <input type="checkbox" name="confirmed" value="1" />
            {text.forgetLabel}
          </label>
          <div class="actions">
            <button class="danger" data-busy={text.approveBusy}>
              {text.forget}
            </button>
            <button class="primary" formaction="trust/cancel">
              {text.cancel}
            </button>
          </div>
        </form>
      </section>
    )
  }

  return (
    <section class="panel">
      <h2>{isHostKey ? text.hostKeyHeading : text.certificateHeading}</h2>
      <p>{isHostKey ? text.hostKeyLead : text.certificateLead}</p>
      <dl class="facts">
        <dt>{text.server}</dt>
        <dd class="mono">{server}</dd>
        {pending.keyType && (
          <>
            <dt>{text.keyType}</dt>
            <dd class="mono">{pending.keyType}</dd>
          </>
        )}
        {pending.reason && (
          <>
            <dt>{text.reason}</dt>
            <dd>{text.reasons[pending.reason] ?? pending.reason}</dd>
          </>
        )}
        <dt>{text.fingerprint}</dt>
        <dd>
          <code class="fingerprint" id="fingerprint">
            {pending.fingerprint}
          </code>
        </dd>
      </dl>
      <p class="help">{isHostKey ? text.hostKeyHow : text.certificateHow}</p>
      <p class="help">{text.savedNote}</p>
      <form method="post" action="trust/approve">
        <ShownTrustFields pending={pending} />
        <div class="actions">
          <button class="primary" data-busy={text.approveBusy}>
            {text.approve}
          </button>
          <button formaction="trust/cancel">{text.cancel}</button>
        </div>
      </form>
    </section>
  )
}

// ---- MT の場所 ----

export const LocationView: FC<{ browse: Browse }> = ({ browse }) => {
  const text = m.location
  const parent = remoteDirname(browse.path)
  return (
    <section class="panel">
      <h2>{text.heading}</h2>
      <p class="lead">{text.lead}</p>
      <dl class="facts">
        <dt>{text.current}</dt>
        <dd>
          <code id="current-path">{browse.path}</code>
        </dd>
      </dl>
      {browse.looksLikeMt && <div class="alert ok">{text.looksLikeMt}</div>}
      <form method="post" action="location/choose">
        <input type="hidden" name="path" value={browse.path} />
        <div class="actions">
          <button class={browse.looksLikeMt ? 'primary' : ''} data-busy={text.chooseBusy}>
            {text.choose}
          </button>
        </div>
      </form>
      <ul class="dirs">
        {parent !== browse.path && (
          <li>
            <form method="post" action="location/browse">
              <input type="hidden" name="path" value={parent} />
              <button>↑ {text.parent}</button>
            </form>
          </li>
        )}
        {browse.directories.map((name) => (
          <li>
            <form method="post" action="location/browse">
              <input type="hidden" name="path" value={`${browse.path === '/' ? '' : browse.path}/${name}`} />
              <button class="mono">{name}/</button>
            </form>
          </li>
        ))}
      </ul>
      {browse.directories.length === 0 && <p class="note">{text.empty}</p>}
      <form method="post" action="location/browse">
        <div class="field">
          <label for="path">{text.pathLabel}</label>
          <div class="inline">
            <input type="text" id="path" name="path" value={browse.path} spellcheck={false} />
            <button>{text.go}</button>
          </div>
        </div>
      </form>
    </section>
  )
}

// ---- パッケージ ----

interface PackageViewProps {
  location: Location
  newPackage: SelectedPackage | undefined
  oldPackage: SelectedPackage | undefined
  staticDir: string | undefined
  staticDirNeeded: { staticFilePath: string | undefined } | undefined
  runs: StoredRun[]
}

export const PackageView: FC<PackageViewProps> = (props) => {
  const { location, newPackage, oldPackage, staticDir, staticDirNeeded, runs } = props
  const text = m.packages
  return (
    <>
      <section class="panel">
        <h2>{text.heading}</h2>
        <p class="lead">{text.lead}</p>
        <dl class="facts">
          <dt>{text.mtDir}</dt>
          <dd>
            <code>{location.mtDir}</code>{' '}
            <form method="post" action="location/change" class="inline-form">
              <button class="link">{text.changeLocation}</button>
            </form>
          </dd>
          <dt>{text.installed}</dt>
          <dd id="installed-version">{location.version ?? text.versionUnknown}</dd>
        </dl>
        <form method="post" action="packages" enctype="multipart/form-data">
          <div class="field">
            <label for="newPackage">{text.newPackage}</label>
            <input type="file" id="newPackage" name="newPackage" accept=".zip,.gz,.tgz" required={!newPackage} />
            <p class="help">
              {newPackage ? text.loaded(newPackage.fileName, newPackage.loaded.version) : text.newPackageHelp}
            </p>
          </div>
          {!location.hasChecksums && (
            <div class="field">
              <label for="oldPackage">{text.oldPackage}</label>
              <input type="file" id="oldPackage" name="oldPackage" accept=".zip,.gz,.tgz" required={!oldPackage} />
              <p class="help">
                {oldPackage
                  ? text.loaded(oldPackage.fileName, oldPackage.loaded.version)
                  : text.oldPackageHelp(location.version)}
              </p>
            </div>
          )}
          {staticDirNeeded && <div class="alert warn">{text.staticDirNeeded(staticDirNeeded.staticFilePath)}</div>}
          <details open={staticDirNeeded !== undefined || staticDir !== undefined}>
            <summary>{text.staticDir}</summary>
            <div class="field">
              <input type="text" name="staticDir" value={staticDir ?? ''} spellcheck={false} aria-label={text.staticDir} />
              <p class="help">{text.staticDirHelp}</p>
            </div>
          </details>
          <div class="actions">
            <button class="primary" data-busy={m.app.busy}>
              {text.submit}
            </button>
          </div>
          <p class="busy-note" role="status">
            {text.submitBusy}
          </p>
        </form>
      </section>
      <section class="panel">
        <h3>{text.history}</h3>
        {runs.length === 0 ? (
          <p class="note">{text.historyEmpty}</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>{text.historyDate}</th>
                <th>{text.historyVersions}</th>
                <th>{text.historyStatus}</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {runs.map((run) => (
                <RunRow run={run} />
              ))}
            </tbody>
          </table>
        )}
      </section>
    </>
  )
}

function runStatusOf(record: RunRecord): keyof typeof m.packages.runStatus {
  if (record.restore?.status === 'completed') return 'restored'
  if (record.restore) return 'restoreFailed'
  return record.status
}

const RunRow: FC<{ run: StoredRun }> = ({ run }) => {
  const { record } = run
  const blocker = restoreBlockerOf(record)
  return (
    <tr>
      <td>{dateLabel(record.createdAt)}</td>
      <td>{m.confirm.versionChange(record.fromVersion ?? undefined, record.toVersion ?? undefined)}</td>
      <td>{m.packages.runStatus[runStatusOf(record)]}</td>
      <td>
        {blocker ? (
          <span class="note">{m.packages.notRestorable[blocker]}</span>
        ) : (
          <form method="post" action="restore/request">
            <input type="hidden" name="run" value={run.id} />
            <button class="small">{m.packages.restore}</button>
          </form>
        )}
      </td>
    </tr>
  )
}

// ---- 確認 ----

const FileList: FC<{ label: string; files: string[] }> = ({ label, files }) => (
  <tr>
    <td>
      {label}
      {files.length > 0 && (
        <details>
          <summary>{m.confirm.showList}</summary>
          <ul class="files mono">
            {files.map((file) => (
              <li>{file}</li>
            ))}
          </ul>
        </details>
      )}
    </td>
    <td class="num">{m.confirm.count(files.length)}</td>
  </tr>
)

function warningText(warning: UpdateWarning): string {
  return warning.type === 'downgrade'
    ? m.confirm.downgrade(warning.from, warning.to)
    : m.confirm.directoryRemoved(warning.directory, warning.fileCount)
}

export const ConfirmView: FC<{ session: Session }> = ({ session }) => {
  const prepared = session.prepared
  if (!prepared) return <></>
  const text = m.confirm
  const { plan, layout } = prepared
  return (
    <section class="panel">
      <h2>{text.heading}</h2>
      <p class="lead">{text.lead}</p>
      <dl class="facts">
        <dt>{text.versions}</dt>
        <dd id="version-change">{text.versionChange(prepared.remoteVersion, prepared.newVersion)}</dd>
        <dt>{text.mtDir}</dt>
        <dd>
          <code>{layout.mtDir}</code>
        </dd>
        <dt>{text.staticDir}</dt>
        <dd>
          <code>{layout.staticDir}</code>
          <div class="help">{text.staticSources[prepared.staticDirSource]}</div>
        </dd>
        <dt>{text.oldSource}</dt>
        <dd>{text.oldSources[prepared.oldManifestSource]}</dd>
      </dl>
      <table class="counts">
        <tbody>
          <FileList label={text.replace} files={plan.replace} />
          <FileList label={text.add} files={plan.add} />
          <FileList label={text.remove} files={plan.remove} />
          <tr>
            <td>{text.unchanged}</td>
            <td class="num">{text.count(plan.unchangedCount)}</td>
          </tr>
        </tbody>
      </table>
      <p class="help">{text.untouchedNote}</p>
      {session.nothingToDo ? (
        <>
          <div class="alert ok">{text.nothingToDo}</div>
          <form method="post" action="confirm/back">
            <div class="actions">
              <button>{text.back}</button>
            </div>
          </form>
        </>
      ) : (
        <form method="post" action="confirm/start">
          {session.resumeRun && <div class="alert ok">{text.resumeNote}</div>}
          {prepared.warnings.length > 0 && (
            <>
              <h3>{text.warnings}</h3>
              {prepared.warnings.map((warning) => (
                <div class="alert warn">
                  <p>{warningText(warning)}</p>
                  <label class="check">
                    <input type="checkbox" name="acknowledged" value={warningIdOf(warning)} required />
                    {text.acknowledge}
                  </label>
                </div>
              ))}
            </>
          )}
          <ul class="plain">
            <li>{text.backupNote(session.resumeRun?.dir ?? session.runsDir)}</li>
            <li>{text.databaseNote}</li>
          </ul>
          <div class="actions">
            <button class="primary" data-busy={text.startBusy}>
              {text.start}
            </button>
            <button formaction="confirm/back" formnovalidate>
              {text.back}
            </button>
          </div>
        </form>
      )}
    </section>
  )
}

// ---- 実行中の処理 ----

/** 進み具合の表示。実行中は、同じものを繰り返し送って差し替える。 */
export const JobProgress: FC<{ snapshot: JobSnapshot }> = ({ snapshot }) => {
  const text = m.job
  const labels = text.phases[snapshot.kind] ?? {}
  return (
    <>
      <ul class="phases">
        {snapshot.phases.map((phase) => (
          <li class={phase.state} data-phase={phase.phase}>
            <div class="row">
              <span>{labels[phase.phase] ?? phase.phase}</span>
              <span class="state">
                {phase.state === 'pending'
                  ? text.waiting
                  : phase.state === 'done'
                    ? `${text.done}（${phase.total.toLocaleString('ja-JP')}）`
                    : `${phase.done.toLocaleString('ja-JP')} / ${phase.total.toLocaleString('ja-JP')}`}
              </span>
            </div>
            {phase.state === 'active' && <progress value={String(phase.done)} max={String(Math.max(phase.total, 1))} />}
          </li>
        ))}
      </ul>
      {snapshot.connectionLimit !== undefined && <p class="note">{text.connectionLimit(snapshot.connectionLimit)}</p>}
      <Warnings snapshot={snapshot} />
    </>
  )
}

const Warnings: FC<{ snapshot: JobSnapshot }> = ({ snapshot }) => {
  if (snapshot.warningCount === 0) return <></>
  return (
    <details>
      <summary>{m.job.warnings(snapshot.warningCount)}</summary>
      <ul class="warnings">
        {snapshot.warnings.map((warning) => (
          <li>
            {warning.path && <code>{warning.path}</code>} {m.job.logKinds[warning.kind]}
            {warning.detail && <span class="note">（{warning.detail}）</span>}
          </li>
        ))}
      </ul>
    </details>
  )
}

const CountRow: FC<{ label: string; count: number }> = ({ label, count }) => (
  <tr>
    <td>{label}</td>
    <td class="num">{m.confirm.count(count)}</td>
  </tr>
)

const PathList: FC<{ label: string; note?: string; files: string[] }> = ({ label, note, files }) =>
  files.length === 0 ? (
    <></>
  ) : (
    <>
      <h3>
        {label}（{m.confirm.count(files.length)}）
      </h3>
      {note && <p class="help">{note}</p>}
      <ul class="files mono">
        {files.map((file) => (
          <li>{file}</li>
        ))}
      </ul>
    </>
  )

const CloseForm: FC = () => (
  <form method="post" action="job/close">
    <button>{m.job.close}</button>
  </form>
)

export const JobView: FC<{ job: Job }> = ({ job }) => {
  const text = m.job
  const isUpdate = job.kind === 'update'

  if (job.status === 'running') {
    return (
      <section class="panel">
        <h2>{isUpdate ? text.updateHeading : text.restoreHeading}</h2>
        <p class="lead">{text.keepOpen}</p>
        <div id="job-progress" data-running="true" aria-live="polite">
          <JobProgress snapshot={job} />
        </div>
        <div class="actions">
          <form method="post" action="job/abort">
            <button class="danger" data-busy={text.aborting} disabled={job.aborting}>
              {job.aborting ? text.aborting : text.abort}
            </button>
          </form>
        </div>
      </section>
    )
  }

  if (job.status !== 'completed') {
    const aborted = job.status === 'aborted'
    return (
      <section class="panel">
        <h2 id="job-result" data-status={job.status}>
          {isUpdate
            ? aborted
              ? text.updateAborted
              : text.updateFailed
            : aborted
              ? text.restoreAborted
              : text.restoreFailed}
        </h2>
        {!aborted && job.error && (
          <div class="alert error" role="alert">
            {job.error.message}
          </div>
        )}
        <p>{isUpdate ? text.failedNote : text.restoreFailedNote}</p>
        <Warnings snapshot={job} />
        <div class="actions">
          <form method="post" action="job/retry">
            <button class="primary" data-busy={text.retryBusy}>
              {text.retry}
            </button>
          </form>
          <CloseForm />
        </div>
      </section>
    )
  }

  if (isUpdate) {
    const result = job.update
    return (
      <>
        <section class="panel">
          <h2 id="job-result" data-status="completed">
            {text.updateCompleted}
          </h2>
          <div class="alert ok">{text.updateSummary(job.toVersion ?? undefined)}</div>
          {result && (
            <>
              <table>
                <tbody>
                  <CountRow label={text.uploaded} count={result.uploaded} />
                  <CountRow label={text.removed} count={result.removed} />
                  <CountRow label={text.removedDirectories} count={result.removedDirectories} />
                  {result.alreadyUpdated > 0 && <CountRow label={text.alreadyUpdated} count={result.alreadyUpdated} />}
                </tbody>
              </table>
              <PathList label={text.mismatches} note={text.mismatchesNote} files={result.mismatches} />
            </>
          )}
          <Warnings snapshot={job} />
        </section>
        <section class="panel">
          <h3>{text.nextHeading}</h3>
          <ol class="next">
            {text.next.map((item) => (
              <li>{item}</li>
            ))}
          </ol>
        </section>
        <section class="panel">
          <p>{text.restoreOffer}</p>
          <p class="help">{text.backupLocation(job.runDir)}</p>
          <div class="actions">
            {result?.restorable && (
              <form method="post" action="restore/request">
                <input type="hidden" name="run" value={job.runId} />
                <button>{text.restore}</button>
              </form>
            )}
            <CloseForm />
          </div>
        </section>
      </>
    )
  }

  const result = job.restore
  return (
    <section class="panel">
      <h2 id="job-result" data-status="completed">
        {text.restoreCompleted}
      </h2>
      <div class="alert ok">{text.restoreSummary(job.fromVersion)}</div>
      {result && (
        <>
          <table>
            <tbody>
              <CountRow label={text.restored} count={result.restored} />
              <CountRow label={text.restoreRemoved} count={result.removed} />
              <CountRow label={text.removedDirectories} count={result.removedDirectories} />
            </tbody>
          </table>
          <PathList label={text.restoreSkipped} files={result.skipped} />
        </>
      )}
      <Warnings snapshot={job} />
      <p>{text.restoreDatabaseNote}</p>
      <div class="actions">
        <CloseForm />
      </div>
    </section>
  )
}

// ---- 復元 ----

export const RestoreView: FC<{ run: StoredRun }> = ({ run }) => {
  const text = m.restore
  const { record } = run
  const states = Object.values(record.before)
  return (
    <section class="panel">
      <h2>{text.heading}</h2>
      <p class="lead">{text.lead}</p>
      <dl class="facts">
        <dt>{text.date}</dt>
        <dd>{dateLabel(record.createdAt)}</dd>
        <dt>{text.versions}</dt>
        <dd id="restore-versions">{text.versionChange(record.fromVersion, record.toVersion)}</dd>
        <dt>{text.restoreCount}</dt>
        <dd>{m.confirm.count(states.filter((state) => state === 'backup').length)}</dd>
        <dt>{text.removeCount}</dt>
        <dd>{m.confirm.count(states.filter((state) => state === 'absent').length)}</dd>
      </dl>
      <ul class="plain">
        <li>{text.conditionNote}</li>
        <li>{text.databaseNote}</li>
      </ul>
      <form method="post" action="restore/start">
        <div class="actions">
          <button class="primary" data-busy={text.startBusy}>
            {text.start}
          </button>
          <button formaction="restore/cancel">{text.cancel}</button>
        </div>
      </form>
    </section>
  )
}
