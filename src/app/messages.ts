import type { LogKind } from '../core/run-record.js'

/**
 * 画面に出す文言。画面の言葉はここに集める（日本語のみ）。
 * 接続やファイル操作の細かい失敗の理由は、それぞれの処理が作った文面をそのまま出す。
 */
export const m = {
  app: {
    title: 'MT 更新ツール（@usualoma/mt-updater）',
    unofficial: 'このツールは、シックス・アパートが提供しているものではありません。',
    quit: '終了する',
    quitDone: '終了しました。このタブは閉じてかまいません。',
    quitDoneDetail: 'もう一度使うときは、ターミナルで同じコマンドを実行してください。',
    disconnect: '切断して、別の接続先を選ぶ',
    connectedTo: (destination: string) => `接続先：${destination}`,
    notFound: 'ページが見つかりません。',
    forbidden: 'この画面は、起動したときにターミナルに表示された URL から開いてください。',
    launchLink: '画面が開かないときは、ここを押してください。',
    launchFailed: 'この起動だけのアドレスで、画面を開けませんでした。',
    launchRetry: 'もう一度試す',
    launchFallback: '127.0.0.1 のアドレスで開く',
    launchFallbackNote:
      '127.0.0.1 のアドレスで開いたときは、画面を開いている間、同じブラウザーで、このコンピューターのほかのポートのページを開かないでください。',
    sharedAddress: (name: string) =>
      `この画面は、起動のたびに変わる名前ではなく、${name} で開いています。画面を開いている間は、同じブラウザーで、このコンピューターのほかのポートのページ（127.0.0.1 や localhost で始まるアドレス）を開かないでください。合い言葉の入った Cookie が、そのページのサーバーにも送られます。`,
    busy: '処理中です…',
    disconnected:
      'このツールとの接続が切れたので、この画面は使えません。ツールを終了したときは、このタブを閉じてください。ツールがまだ動いているときは、ターミナルに表示された URL から開き直してください。',
    unexpected: (message: string) => `処理できませんでした：${message}`,
  },

  cli: {
    help: [
      '使い方: mt-updater [オプション]',
      '',
      '手元でサーバーを起動し、ブラウザーで操作画面を開きます。',
      '',
      'オプション:',
      '  --port <番号>  待ち受けるポート（省くと、空いているポートを使います）',
      '  --no-open      ブラウザーを自動で開かない',
      '  -v, --version  バージョンを表示する',
      '  -h, --help     この説明を表示する',
    ].join('\n'),
    unknownOption: (option: string) => `分からないオプションです: ${option}`,
    started: (version: string) =>
      `MT 更新ツール（@usualoma/mt-updater）${version} を起動しました。ブラウザーが開かないときは、次の URL を開いてください。`,
    howToStop: '終了するには、画面の〔終了する〕を押すか、ここで Ctrl+C を押します。',
    stopping: '終了しています…',
    failed: (message: string) => `起動できませんでした: ${message}`,
    unexpected: (detail: string) => `思わぬエラーが起きました: ${detail}`,
  },

  steps: ['接続', 'MT の場所', 'パッケージ', '確認', '更新'],

  connect: {
    heading: '接続先',
    lead: '更新したい Movable Type が置かれているサーバーに接続します。',
    saved: '前に使った接続先',
    savedUse: 'この設定を使う',
    protocol: '接続方法',
    sftp: 'SFTP',
    ftps: 'FTPS（FTP over TLS）',
    plainFtpNote: '暗号化しない FTP には対応していません。',
    host: 'ホスト名',
    port: 'ポート',
    portHelp: '空欄なら、SFTP は 22、FTPS は 21（暗黙的 FTPS は 990）を使います。',
    username: 'ユーザー名',
    authType: '認証',
    authPassword: 'パスワード',
    authKey: '秘密鍵',
    authAgent: 'ssh-agent',
    password: 'パスワード',
    keyPath: '秘密鍵のファイル',
    keyPathHelp: 'このコンピューター上のパスを入力します（例：~/.ssh/id_ed25519）。',
    passphrase: '秘密鍵のパスフレーズ',
    passphraseHelp: 'パスフレーズを設定していない鍵なら、空欄のままにします。',
    implicit: '暗黙的 FTPS（接続した時点で暗号化を始める方式）を使う',
    advanced: '詳細設定',
    concurrency: '同時に処理するファイル数',
    concurrencyHelp: '1〜8。空欄なら、SFTP は 8、FTPS は 3 です。サーバーに拒否されたときは自動で減らします。',
    secretsNote:
      'パスワードとパスフレーズは保存しません。それ以外の設定は、このコンピューターに保存して次回に使います。',
    browserSaveNote:
      'ブラウザーやパスワード管理ソフトに保存するかを尋ねられても、保存しないでください。保存したものは、このツールの終了後に、同じアドレスで動く別のプログラムのページにも入力されることがあります。',
    submit: '接続する',
    submitBusy: '接続しています…',
    hostRequired: 'ホスト名を入力してください。',
    usernameRequired: 'ユーザー名を入力してください。',
    passwordRequired: 'パスワードを入力してください。',
    keyPathRequired: '秘密鍵のファイルを入力してください。',
    portInvalid: 'ポートは 1〜65535 の数で入力してください。',
    concurrencyInvalid: '同時に処理するファイル数は 1〜8 の数で入力してください。',
    keyUnreadable: (path: string, reason: string) => `秘密鍵のファイルを読めません（${path}）：${reason}`,
  },

  trust: {
    hostKeyHeading: 'サーバーのホスト鍵の確認',
    hostKeyLead: 'このサーバーに接続するのは初めてです。相手が本物のサーバーであることを、ホスト鍵の指紋で確かめてください。',
    hostKeyHow:
      'サーバーの管理者や、レンタルサーバーのコントロールパネル・マニュアルに書かれている指紋と同じであれば、本物です。',
    certificateHeading: 'サーバーの証明書の確認',
    certificateLead:
      'このサーバーの証明書は、通常の方法では確認できませんでした。相手が本物のサーバーであることを、証明書の指紋で確かめてください。',
    certificateHow:
      '自己署名の証明書を使っているサーバーでは、この確認が必要です。サーバーの管理者に、証明書の SHA-256 の指紋を確かめてください。',
    server: 'サーバー',
    fingerprint: '指紋',
    keyType: '鍵の種類',
    reason: '確認できなかった理由',
    savedNote: '承認した指紋は保存し、次回からは同じサーバーであることを自動で確かめます。',
    approve: '指紋が正しいことを確かめたので、承認して接続する',
    approveBusy: '接続しています…',
    cancel: '接続しない',
    changedHostKeyHeading: 'サーバーのホスト鍵が、前回と違います',
    changedCertificateHeading: 'サーバーの証明書が、前回と違います',
    changedLead:
      '接続を止めました。通信を盗み見ようとする別のサーバーにつながっている可能性があります。サーバーの管理者に、鍵や証明書を入れ替えたかどうかを確かめてください。',
    expected: '前回承認した指紋',
    presented: '今回サーバーが示した指紋',
    forgetLabel: 'サーバー側で入れ替えたことを確かめたので、前回承認した指紋を消す',
    forget: '指紋を消して、確認をやり直す',
    forgetRequired: '指紋を消すには、チェックを入れてください。',
    reasons: {
      DEPTH_ZERO_SELF_SIGNED_CERT: '自己署名の証明書です',
      SELF_SIGNED_CERT_IN_CHAIN: '証明書の発行元が、信頼されている認証局ではありません',
      UNABLE_TO_VERIFY_LEAF_SIGNATURE: '証明書の発行元を確認できません',
      UNABLE_TO_GET_ISSUER_CERT_LOCALLY: '証明書の発行元を確認できません',
      CERT_HAS_EXPIRED: '証明書の有効期限が切れています',
      CERT_NOT_YET_VALID: '証明書の有効期間が、まだ始まっていません',
      ERR_TLS_CERT_ALTNAME_INVALID: '証明書が、このホスト名のものではありません',
    } as Record<string, string>,
  },

  location: {
    heading: 'Movable Type の場所',
    lead: '接続先の中で、Movable Type（mt.cgi があるディレクトリ）を選びます。',
    current: '今見ているディレクトリ',
    pathLabel: 'ディレクトリを直接入力する',
    go: '移動',
    parent: '上のディレクトリへ',
    empty: 'この中にディレクトリはありません。',
    looksLikeMt: 'このディレクトリに Movable Type があるようです。',
    choose: 'このディレクトリを使う',
    chooseBusy: '確認しています…',
    notMt: (path: string) => `${path} に Movable Type が見つかりません（lib/MT.pm も CHECKSUMS もありません）。`,
    cannotList: (path: string, reason: string) => `${path} を開けません：${reason}`,
  },

  packages: {
    heading: '新しいパッケージ',
    lead: '更新に使う Movable Type のパッケージ（zip または tar.gz）を選びます。',
    mtDir: 'Movable Type の場所',
    changeLocation: '場所を変える',
    installed: '設置済みのバージョン',
    versionUnknown: '不明',
    newPackage: '新しいバージョンのパッケージ',
    newPackageHelp: 'Movable Type 8.0.2 以降のパッケージ（CHECKSUMS を含むもの）を選びます。',
    loaded: (name: string, version: string | undefined) =>
      `選択済み：${name}${version ? `（バージョン ${version}）` : ''}。別のファイルを選ぶと入れ替えます。`,
    oldPackage: '設置済みのバージョンのパッケージ',
    oldPackageHelp: (version: string | undefined) =>
      `接続先に CHECKSUMS が無いので、どのファイルが Movable Type のものかを知るために使います。` +
      (version ? `設置済みと同じバージョン ${version} のパッケージを選んでください。` : '設置済みと同じバージョンのパッケージを選んでください。'),
    staticDir: 'mt-static の場所',
    staticDirHelp:
      '通常は自動で見つけます。見つからないときや、違う場所が使われたときだけ、接続上のパスを入力します。',
    staticDirNeeded: (staticFilePath: string | undefined) =>
      'mt-static の場所を自動で見つけられませんでした。接続上のパスを入力してください。' +
      (staticFilePath ? `（mt-config.cgi の StaticFilePath は ${staticFilePath} です。）` : ''),
    submit: 'パッケージを読み込んで、更新内容を確認する',
    submitBusy: 'パッケージを展開して、接続先を調べています…（数十秒かかることがあります）',
    newRequired: '新しいバージョンのパッケージを選んでください。',
    oldRequired: '設置済みのバージョンのパッケージも選んでください。',
    tooLarge: 'ファイルが大きすぎます。',
    history: 'この場所で行った更新',
    historyEmpty: 'この場所で行った更新は、まだありません。',
    historyDate: '日時',
    historyVersions: 'バージョン',
    historyStatus: '状態',
    restore: '更新前の状態に戻す',
    runStatus: {
      completed: '完了',
      failed: '途中で止まった',
      running: '途中で止まった',
      restored: '復元済み',
      restoreFailed: '復元が途中で止まった',
    },
    notRestorable: {
      NOT_COMPLETED: '同じパッケージを選んで更新をやり直すと、続きから進みます。',
      NO_BACKUP: 'バックアップが無いので、復元できません。',
      ALREADY_RESTORED: '',
    },
  },

  confirm: {
    heading: '更新内容の確認',
    lead: '接続先には、まだ何も書き込んでいません。内容を確かめてから、更新を始めてください。',
    versions: 'バージョン',
    versionChange: (from: string | undefined, to: string | undefined) => `${from ?? '不明'} → ${to ?? '不明'}`,
    mtDir: 'Movable Type の場所',
    staticDir: 'mt-static の場所',
    staticSources: {
      user: '入力された場所',
      config: 'mt-config.cgi の StaticFilePath',
      'config-mapped': 'mt-config.cgi の StaticFilePath から、接続上の場所を探して見つけたもの',
      default: 'Movable Type のディレクトリの中',
    } as Record<string, string>,
    oldSource: '設置済みのファイルの一覧',
    oldSources: {
      server: '接続先の CHECKSUMS',
      package: '指定された設置済みバージョンのパッケージ',
    },
    replace: '置き換えるファイル',
    add: '追加するファイル',
    remove: '削除するファイル',
    unchanged: '変更しないファイル',
    count: (count: number) => `${count.toLocaleString('ja-JP')} 件`,
    showList: '一覧を見る',
    untouchedNote:
      'どちらのパッケージにも入っていないファイル（mt-config.cgi、追加したプラグイン、アップロードしたファイルなど）には触れません。',
    backupNote: (dir: string) =>
      `置き換える・削除するファイルは、先にすべてダウンロードして、このコンピューターの ${dir} にバックアップします。更新の後で、このバックアップから元に戻せます。`,
    databaseNote: 'このツールが扱うのはファイルだけです。データベースのバックアップは、別に取っておいてください。',
    resumeNote: '前回、途中で止まった更新の続きから進めます。済んでいるファイルは飛ばします。',
    warnings: '確認が必要な点',
    downgrade: (from: string, to: string) =>
      `設置済みのバージョン（${from}）より古いバージョン（${to}）に入れ替えようとしています。`,
    directoryRemoved: (directory: string, count: number) =>
      `${directory} が丸ごと削除されます（${count.toLocaleString('ja-JP')} ファイル）。新しいパッケージには含まれていません。`,
    acknowledge: '内容を確かめたので、このまま進める',
    acknowledgeRequired: '確認が必要な点のすべてにチェックを入れてください。',
    nothingToDo: '接続先は、既にこのパッケージと同じ内容です。更新するファイルはありません。',
    start: '更新を始める',
    startBusy: '始めています…',
    back: 'パッケージを選び直す',
  },

  job: {
    updateHeading: '更新しています',
    restoreHeading: '更新前の状態に戻しています',
    keepOpen: '終わるまで、この画面とターミナルを閉じないでください。',
    phases: {
      update: {
        scan: '接続先の状態を調べる',
        verify: '置き換える・削除するファイルをバックアップする',
        upload: '新しいファイルをアップロードする',
        remove: '不要になったファイルを削除する',
        checksums: '新しい CHECKSUMS を置く',
      },
      restore: {
        scan: '接続先の状態を調べる',
        restore: 'バックアップからファイルを戻す',
        remove: '更新で追加したファイルを削除する',
        checksums: 'CHECKSUMS を更新前の状態に戻す',
      },
    } as Record<string, Record<string, string>>,
    waiting: '待機中',
    done: '完了',
    abort: '中断する',
    aborting: '中断しています…',
    warnings: (count: number) => `注意（${count.toLocaleString('ja-JP')} 件）`,
    connectionLimit: (limit: number) =>
      `サーバーが同時に受け付ける接続の数に合わせて、接続を ${limit} 本に減らしました。`,
    logKinds: {
      'stale-temp-removed': '前回の実行が残した一時ファイルを消しました',
      mismatch: '接続先のファイルが、設置済みのパッケージと違う内容でした（バックアップして置き換えます）',
      missing: '置き換えるはずのファイルが接続先にありませんでした（新しく置きます）',
      'unexpected-existing': '追加するファイルと同じ名前のファイルが既にありました（バックアップして置き換えます）',
      'already-updated': '既に新しい内容でした',
      'already-removed': '既に削除されていました',
      uploaded: 'アップロードしました',
      removed: '削除しました',
      'directory-removed': '空になったディレクトリを削除しました',
      'chmod-unsupported':
        'このサーバーではパーミッションを変更できません。実行権限が必要なファイルは、後で確かめてください',
      'chmod-failed': 'パーミッションを変更できませんでした',
      'rename-fallback': '上書きの改名ができないサーバーなので、削除してから改名する方法に切り替えました',
      retry: '失敗したので、もう一度試しました',
      restored: 'バックアップから戻しました',
      'restore-skipped': '元の内容が分からないので、戻しませんでした',
    } satisfies Record<LogKind, string>,

    updateCompleted: '更新が終わりました',
    updateSummary: (version: string | undefined) =>
      version ? `接続先のファイルは、Movable Type ${version} の内容になりました。` : '接続先のファイルを、新しいパッケージの内容にしました。',
    uploaded: 'アップロードしたファイル',
    removed: '削除したファイル',
    removedDirectories: '削除した空のディレクトリ',
    alreadyUpdated: '既に新しい内容だったファイル',
    mismatches: '設置済みのパッケージと内容が違っていたファイル',
    mismatchesNote:
      '次のファイルは、接続先で書き換えられていました。バックアップを取ったうえで、新しいパッケージの内容に置き換えました。',
    nextHeading: 'この後に行うこと',
    next: [
      'ブラウザーで管理画面（mt.cgi）を開き、サインインします。データベースのアップグレードが必要な場合は、その画面が表示されます。',
      'PSGI や FastCGI で動かしている場合は、Movable Type のプロセスを再起動します。',
      '管理画面と公開しているサイトが、今までどおり表示されることを確かめます。',
    ],
    backupLocation: (dir: string) => `更新前のファイルのバックアップ：${dir}`,
    restoreOffer: '問題があったときは、ファイルを更新前の状態に戻せます。',
    restore: '更新前の状態に戻す',

    updateFailed: '更新が途中で止まりました',
    updateAborted: '更新を中断しました',
    failedNote:
      '接続先は、新旧のファイルが混ざった状態です。〔続きから実行する〕を選ぶと、済んだファイルを飛ばして続きから進みます。',
    failedFile: '問題のあったファイル',
    retry: '続きから実行する',
    retryBusy: '始めています…',

    restoreCompleted: '更新前の状態に戻しました',
    restoreSummary: (version: string | null) =>
      version ? `接続先のファイルは、Movable Type ${version} の内容に戻りました。` : '接続先のファイルを、更新前の内容に戻しました。',
    restored: 'バックアップから戻したファイル',
    restoreRemoved: '削除したファイル（更新で追加したもの）',
    restoreSkipped: '元の内容が分からず、戻せなかったファイル',
    restoreDatabaseNote:
      '戻したのはファイルだけです。更新の後でデータベースをアップグレードしていた場合は、データベースも別にバックアップから戻してください。',
    restoreFailed: '復元が途中で止まりました',
    restoreAborted: '復元を中断しました',
    restoreFailedNote: '〔続きから実行する〕を選ぶと、済んだファイルを飛ばして続きから進みます。',
    close: 'パッケージの選択に戻る',
    alreadyRunning: '別の処理を実行中です。',
    notRunning: '実行中の処理はありません。',
  },

  restore: {
    heading: '更新前の状態に戻す',
    lead: '次の更新で変更したファイルを、バックアップから元に戻します。',
    date: '更新した日時',
    versions: 'バージョン',
    versionChange: (from: string | null, to: string | null) => `${to ?? '不明'} → ${from ?? '不明'} に戻す`,
    restoreCount: 'バックアップから戻すファイル',
    removeCount: '削除するファイル（更新で追加したもの）',
    conditionNote:
      '更新の後で、接続先の Movable Type に別の更新が行われていないことを確かめてから始めます（CHECKSUMS が更新のときのままかどうかで判断します）。',
    databaseNote:
      '戻すのはファイルだけです。更新の後でデータベースをアップグレードしていた場合は、データベースも別にバックアップから戻す必要があります。',
    start: '更新前の状態に戻す',
    startBusy: '始めています…',
    cancel: 'やめる',
    notFound: 'その更新の記録が見つかりません。',
    blocked: {
      NOT_COMPLETED: '更新が最後まで終わっていないので、復元できません。',
      NO_BACKUP: 'バックアップが無いので、復元できません。',
      ALREADY_RESTORED: 'この更新は、既に復元済みです。',
    },
    otherDestination: 'その更新は、今の接続先・今の場所で行ったものではありません。',
  },
}

export type Messages = typeof m
