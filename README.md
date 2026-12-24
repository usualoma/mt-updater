# MT 更新ツール（@usualoma/mt-updater）

> このツールは、シックス・アパートが提供しているものではありません。

SFTP または FTPS で接続し、サーバーに設置済みの [Movable Type](https://www.movabletype.jp/) を、新しいパッケージの内容に更新するツールです。

パッケージに入っている `CHECKSUMS`（ファイルごとの MD5 の一覧）を新旧で比べ、変わったファイルだけをアップロードし、無くなったファイルだけを削除します。`mt-config.cgi`、追加したプラグイン、アップロードしたファイルのように、どちらのパッケージにも入っていないファイルには触れません。

操作はブラウザーの画面で行います。コマンドを実行すると手元のコンピューターで小さなサーバーが起動し、ブラウザーに操作画面が開きます。

![更新内容の確認の画面。9.2.1 から 9.3.1 への更新で、置き換えるファイル 675 件、追加するファイル 59 件、削除するファイル 21 件、変更しないファイル 5,460 件と表示している](.github/images/mt-updater-confirm.png)

## 必要なもの

- Node.js 22 以上
- 更新先のサーバーに SFTP または FTPS で接続できること（暗号化しない FTP には対応していません）
- 新しいバージョンの Movable Type のパッケージ（zip または tar.gz）。`CHECKSUMS` を含む 8.0.2 以降のもの

## 使い方

```bash
npx @usualoma/mt-updater
```

ブラウザーが開かないときは、ターミナルに表示された URL を開きます。終了するには、画面の〔終了する〕を押すか、ターミナルで Ctrl+C を押します。

| オプション | 意味 |
|---|---|
| `--port <番号>` | 待ち受けるポート。省くと、空いているポートを使います |
| `--no-open` | ブラウザーを自動で開かない |
| `-v`, `--version` | バージョンを表示する |
| `-h`, `--help` | 使い方を表示する |

### 画面での手順

1. **接続**：接続方法（SFTP／FTPS）、ホスト名、ユーザー名、認証の方法を入力します。SFTP はパスワード、秘密鍵、ssh-agent に対応しています。FTPS は明示的（既定）と暗黙的の両方に対応しています。
2. **サーバーの確認**：初めて接続する SFTP サーバーでは、ホスト鍵のフィンガープリントを表示します。サーバーの管理者やレンタルサーバーのマニュアルに書かれているフィンガープリントと同じことを確かめて、承認します。FTPS では、証明書を通常の方法で確認できなかったとき（自己署名の証明書など）だけ、証明書のフィンガープリントを表示します。
3. **MT の場所**：接続先のディレクトリをたどって、`mt.cgi` があるディレクトリを選びます。
4. **パッケージ**：新しいバージョンのパッケージを選びます。
5. **確認**：置き換える・追加する・削除するファイルの件数と一覧を表示します。この時点では、接続先に何も書き込んでいません。
6. **更新**：進み具合を表示します。終わると、この後に行うこと（管理画面へのサインイン、データベースのアップグレードなど）を案内します。

### ssh-agent を使うとき

認証で「ssh-agent」を選ぶと、環境変数 `SSH_AUTH_SOCK` が指すエージェントを使います。`~/.ssh/config` の `IdentityAgent` は読みません。

[1Password の SSH エージェント](https://developer.1password.com/docs/ssh/agent/)を使うときは、`SSH_AUTH_SOCK` を 1Password のソケットに向けて起動します。macOS での既定の場所は、次のとおりです。

```bash
SSH_AUTH_SOCK="$HOME/Library/Group Containers/2BUA8C4S2C.com.1password/t/agent.sock" npx @usualoma/mt-updater
```

Linux では `~/.1password/agent.sock` です。接続するときに、1Password が鍵を使ってよいかを尋ねます。

### 接続先に CHECKSUMS が無いとき

`CHECKSUMS` がパッケージに入ったのは 8.0.2 からです。それより前のバージョンが設置されているサーバーには `CHECKSUMS` が無いので、どのファイルが Movable Type のものかを知るために、**設置済みと同じバージョンのパッケージ**も選びます。違うバージョンのパッケージを選んだときは、サーバーの `lib/MT.pm` と比べて気づき、更新を始める前に止まります。

## 更新のしくみ

1. 接続先の `CHECKSUMS`（無ければ、設置済みバージョンのパッケージ）と、新しいパッケージの `CHECKSUMS` を比べます。
2. 置き換える・削除するファイルをすべてダウンロードし、手元にバックアップします。内容が設置済みのパッケージと違っていたファイル（サーバー上で書き換えられていたファイル）は、バックアップを取ったうえで置き換え、完了の画面に一覧を出します。
3. バックアップがそろってから、新しいファイルをアップロードします。別の名前でアップロードしてから改名するので、書きかけのファイルが公開されることはありません。
4. 新しいパッケージに無くなったファイルを削除します。空になったディレクトリも削除します。
5. 最後に、新しい `CHECKSUMS` を置きます。

- **mt-static**：`mt-config.cgi` の `StaticFilePath` を見て場所を決めます。指定が無ければ Movable Type のディレクトリの中の `mt-static` を使います。FTP のように、接続上のパスがサーバー上のパスと違うときは、自動で探します。見つからないときは、画面で入力します。
- **PLUGIN_VERSIONS**：Movable Type 9 のパッケージに入っている `PLUGIN_VERSIONS`（同梱プラグインのバージョンの一覧）は、`CHECKSUMS` に載っていません。このファイルだけは接続先のものと内容を直接比べ、違っていれば、ほかのファイルと同じように置き換えます。
- **パーミッション**：置き換えるファイルは、元のパーミッションを保ちます。新しく追加する `*.cgi`（Movable Type のディレクトリ直下）と `tools/` 以下のファイルには、サーバーの `mt.cgi` と同じパーミッションを付けます。
- **確認が必要な更新**：設置済みより古いバージョンへの入れ替えや、`plugins/` や `addons/` 直下のディレクトリ（プラグイン 1 つ分）が丸ごと削除される更新では、警告を表示し、チェックを入れるまで始めません。
- **途中で止まったとき**：通信が切れたときは自動でつなぎ直します。それでも止まったときは〔続きから実行する〕で、済んだファイルを飛ばして続きから進みます。ツールを起動し直した後でも、同じ接続先・同じ場所・同じパッケージを選べば、続きから進みます。

### 更新前の状態に戻す

更新が終わった後の画面と、パッケージを選ぶ画面の「この場所で行った更新」から、バックアップを使ってファイルを更新前の状態に戻せます。置き換えたファイルと削除したファイルを戻し、更新で追加したファイルを削除します。

- 戻せるのは、その更新の後で別の更新が行われていないときだけです（接続先の `CHECKSUMS` が更新のときのままかどうかで判断します）。
- 戻すのはファイルだけです。更新の後でデータベースをアップグレードしていた場合は、データベースも別にバックアップから戻す必要があります。

**このツールが扱うのはファイルだけです。データベースのバックアップは、更新の前に別に取っておいてください。**

## このコンピューターに保存するもの

`~/.mt-updater/` に保存します。環境変数 `MT_UPDATER_HOME` で場所を変えられます。

| 場所 | 内容 |
|---|---|
| `config.json` | 前に使った接続先（ホスト名、ポート、ユーザー名、認証の方法、秘密鍵のファイルのパス、MT の場所など）と、承認したホスト鍵・証明書のフィンガープリント |
| `runs/<日時>-<ID>/` | 更新 1 回ごとの記録、ログ、置き換えた・削除したファイルのバックアップ |

- **パスワードと、秘密鍵のパスフレーズは保存しません。** ツールが動いている間だけ、メモリに持ちます。
- ブラウザーやパスワード管理ソフトが、接続の画面に入力したパスワードを保存するかを尋ねることがあります（画面の側からは、止めきれません）。保存しないでください。保存したものは、画面のアドレス（`127.0.0.1:<ポート>` など）に結び付くので、ツールの終了後に同じアドレスで動く別のプログラムのページにも入力されることがあります。
- `mt-config.cgi` にはデータベースのパスワードが書かれているので、メモリ上で `StaticFilePath` の行だけを取り出します。ファイルに保存したり、ログに出したりはしません。
- バックアップは自動では消しません。要らなくなったら、`runs/` の下のディレクトリを削除してください（削除した更新は、元に戻せなくなります）。

## 安全のためのしくみ

- 手元のサーバーは、このコンピューターの中（`127.0.0.1` と `::1`）からの接続だけを受け付けます。起動のたびに作る合い言葉を URL に含めていて、その URL から開いたブラウザーだけが操作できます。ほかのサイトのページからの操作は断ります。
- ブラウザーを自動で開くときは、合い言葉を含む URL をコマンドの引数には渡しません（引数は、同じコンピューターのほかの利用者からも見えるため）。本人だけが読めるファイルを `~/.mt-updater/tmp/` に作り、それを開いて画面に移ります。このファイルは、画面が開いた時点で消します。
- 画面は、起動のたびに変わる経路（`/s/<乱数>/`）で開き、合い言葉の入った Cookie も、その経路にだけ結び付けます。ブラウザーの Cookie はポートを区別しないので、経路を限らないと、同じブラウザーで開いたこのコンピューターのほかのポートのサーバーにも、Cookie が送られてしまうためです（前に起動したときのポートを、ほかの利用者のプログラムが使っている場合も含みます）。ほかのサーバーは、この経路を知りません。合い言葉の無い URL（`http://127.0.0.1:<ポート>/`）からは、画面を開けません。
- ツールを終了すると、開いたままの画面は使えなくなります。入力欄とボタンを止め、入力してあったパスワードを消します。終了した後に同じポートで待ち受けた別のプログラムへ、入力を送ってしまわないためです。ブラウザーでスクリプトを止めている場合は働かないので、終了したら、タブを閉じてください。
- 自動で開いた画面は、Chrome や Edge などの Chromium 系のブラウザーと Firefox では、`127.0.0.1` ではなく、起動のたびに変わる名前（`<乱数>.localhost`）で開きます。同じポートで以前に動いていた別のサーバーと、ブラウザーの中の保存場所（キャッシュや Service Worker の登録）を分けるためです。これらのブラウザーは、この名前を DNS に問い合わせずに、このコンピューターに向けます。届く先になる 2 つのアドレス（`127.0.0.1` と `::1`）の同じポートは、どちらもこのツールが押さえます。この名前で開けなかったときは、勝手に `127.0.0.1` には切り替えず、開けなかったことを知らせます。
- そのほかのブラウザー（Safari など）では、この名前がどこに届くかを確かめられないので、`127.0.0.1` で開きます。ターミナルに表示された URL から開いたときも同じです。
- `127.0.0.1` で開いた画面は、同じポートで以前に動いていた別のサーバーと、ブラウザーの中の保存場所（キャッシュや Service Worker の登録）を共有します。画面を開くときに、残っているキャッシュを捨てさせ、Service Worker の登録を外しますが、悪意のある Service Worker が先に登録されていた場合は、合い言葉がそこを通るのを止められません。信頼できない内容を配っていたことのあるポートを、`--port` に指定しないでください。起動のたびに変わる名前で開いた画面には、以前のものは残っていません。
- SFTP のホスト鍵と、承認した FTPS の証明書は、フィンガープリントを保存して次回から自動で確かめます。前回と違っていたら、接続を止めます。
- FTPS では、暗号化を始められないサーバーには、ユーザー名もパスワードも送りません。

## 制限

- 画面の言語は日本語だけです。
- FTPS のサーバーが、外から届かないアドレスをデータ接続の宛先として返す場合（NAT の内側にあり、設定が合っていないサーバー）は、ファイルの一覧や転送に失敗します。
- パーミッションを変更できない FTPS サーバーでは、警告を出して先に進みます。実行権限が必要なファイルは、後で確かめてください。
- パッケージに入っていないプラグインやテーマは更新しません。
- 動作は、Docker で動かした OpenSSH、vsftpd、ProFTPD と、Movable Type 8.0.0〜8.8.8 と 9.2.1・9.3.1 のパッケージで確かめています。Movable Type 7 のパッケージと、Windows での動作は確かめていません。

## 開発

```bash
npm install
```

| コマンド | 内容 |
|---|---|
| `npm run check` | 型チェック、テスト、ビルド |
| `npm test` | テスト（接続先はメモリ上の偽物） |
| `npm run test:servers` | Docker で動かす実サーバー（OpenSSH、vsftpd、ProFTPD）でのテスト。先に `npm run servers:up`、後で `npm run servers:down` |
| `npm run test:e2e` | 本物のブラウザーで画面を操作するテスト。初回だけ `npx playwright install chromium` |
| `npm run test:pack` | 配布物（`npm pack` で作るファイル）だけで起動できることの確認 |

手元にある実物のパッケージ（`MT-8.8.7.tar.gz` など）でも確かめるときは、置いてあるディレクトリを `MT_PACKAGES_DIR` に指定して、`npm test` や `npm run test:servers` を実行します。

ビルドした `dist/cli.js` には、依存ライブラリをすべてまとめて入れています。それぞれのライセンスは、ビルドのときに `dist/THIRD-PARTY-LICENSES.txt` に書き出します。

### 公開の手順

1. 実サーバーとブラウザーのテストを通す。

   ```bash
   npm run servers:up
   ```

   ```bash
   npm run test:servers
   ```

   ```bash
   npm run servers:down
   ```

   ```bash
   npm run test:e2e
   ```

2. バージョンを上げる（コミットとタグが作られます）。

   ```bash
   npm version patch
   ```

3. 公開する。公開の前に、`npm run check` と配布物の確認が自動で走ります。

   ```bash
   npm publish
   ```

4. コミットとタグを送る。

   ```bash
   git push --follow-tags
   ```

5. 公開されたものを、別のディレクトリで確かめる。

   ```bash
   npx @usualoma/mt-updater@latest --version
   ```

## LICENSE

The MIT License (MIT)

Copyright (c) 2026 Taku Amano

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
