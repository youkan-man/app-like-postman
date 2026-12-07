# MiniPost デスクトップ版

MiniPostの画面、Chromium、Pythonの通信処理を一緒に配布します。Python、Node.js、Docker、WebView2を利用者が追加で導入する必要はありません。アプリを起動すると専用ウィンドウが開き、HTTP通信の処理も自動で開始します。

画面・スクリプト編集・保存済みデータの閲覧はインターネット接続なしで利用できます。HTTPリクエストの送信には、指定したサーバーに接続できるネットワークが必要です。

## ダウンロードと起動

[GitHub Releases](https://github.com/youkan-man/app-like-postman/releases/latest) の **Assets** から利用するOS・CPUに対応するファイルを選びます。GitHubが自動で付ける **Source code** はソースコードです。起動するには、下記のアプリ配布物を使用します。

| OS・CPU | ファイル | 操作 |
| --- | --- | --- |
| Windows x64 | `MiniPost-1.0.0-windows-x64-setup.exe` | 実行してインストールし、スタートメニューからMiniPostを起動 |
| Windows x64 | `MiniPost-1.0.0-windows-x64-portable.exe` | インストールせずに直接実行 |
| macOS Apple Silicon | `MiniPost-1.0.0-macos-arm64.zip` | 展開した `MiniPost.app` をアプリケーションフォルダーへ移動して起動 |
| macOS Intel | `MiniPost-1.0.0-macos-x64.zip` | 展開した `MiniPost.app` をアプリケーションフォルダーへ移動して起動 |
| Linux x64 | `MiniPost-1.0.0-linux-x86_64.AppImage` | ファイルを実行可能にして起動 |
| Linux x64 | `MiniPost-1.0.0-linux-x64.tar.gz` | 任意のフォルダーに展開し、`minipost` を起動 |

上記は1.0.0のファイル名です。以降のリリースではバージョン番号が変わります。

WindowsのPortable版も、保存データはUSBメモリーや実行ファイルの隣ではなく、下記のユーザーデータフォルダーに置きます。Setup版とPortable版は同じユーザーの保存データを使用します。

Linux版はUbuntu 22.04上でビルドします。glibc 2.35以降とデスクトップ環境が必要です。AppImageの起動に必要なFUSE 2がない場合は、FUSEを使わないtar.gz版も利用できます。tar.gz版は実行ファイルだけを移動せず、展開したフォルダー全体を保持してください。Chromiumのサンドボックスは有効なまま起動します。

Linuxで日本語が四角い文字になる場合は、OSに日本語フォントを追加してください。Ubuntuでは `sudo apt-get install fonts-noto-cjk` で導入し、MiniPostを再起動します。アプリはOSのフォントを使用します。

Windows版はコード署名なし、macOS版はアドホック署名のみでDeveloper IDの署名・Appleの公証はありません。Windowsでは発行元が未確認と表示され、macOSでは通常のダブルクリックだけでは起動できない場合があります。これは署名状況による制限です。

## 保存データ

アプリの画面は常に `minipost://app` を使用します。内部の通信処理が利用するポート番号は起動ごとに変わっても、画面の保存先は変わりません。通常のブラウザとは別の保存領域です。

| OS | ユーザーデータフォルダー |
| --- | --- |
| Windows | `%APPDATA%\MiniPost` |
| macOS | `~/Library/Application Support/MiniPost` |
| Linux | `~/.config/MiniPost`。`XDG_CONFIG_HOME` を設定している場合はその配下の `MiniPost` |

コレクション・環境変数・スクリプト・履歴・レイアウトは、既存の画面と同じ操作で保存します。**データ管理 → サーバーへ保存** を実行した場合、保存先はこのフォルダー内の `workspace.json` です。デスクトップ版では、この「サーバー」はアプリに同梱したローカルの通信処理を指します。起動だけでこのファイルを作成したり、保存済みファイルを自動で読み込んだりはしません。

一時変数など、現在のセッションだけで保持するデータの扱いはブラウザ版と同じです。アプリのユーザーデータフォルダーは暗号化された保管庫ではありません。認証情報も含むため、バックアップを第三者と共有しないでください。

### ブラウザ版から移行する

1. これまで利用していたMiniPostを開き、**データ管理 → 全体エクスポート** でJSONを書き出します。
2. デスクトップ版を起動し、**インポート** でそのJSONを選びます。
3. 確認画面で、既存の内容への追加または置換を選んで取り込みます。

ブラウザの保存領域をアプリが自動で読み取ることはありません。Dockerのボリュームに保存している場合も、従来の画面で必要なデータを読み込んでから全体エクスポートします。

### アプリを更新する

MiniPostを終了してから、新しいバージョンをインストールするか、展開済みアプリを入れ替えます。アプリ配布物とユーザーデータフォルダーは別なので、アプリの更新で保存先は変わりません。更新前に **全体エクスポート** を実行すると、画面から復元できるバックアップを残せます。

自動更新は行いません。新しい配布物はGitHub Releasesから入手します。

## ローカル通信の仕組み

Electronが専用ウィンドウと保存領域を管理し、同梱のPythonプロセスが既存のMiniPost APIを提供します。Pythonは `127.0.0.1` のみに待ち受け、起動ごとに生成した認証トークンを受け付けます。画面からのAPI通信はElectron内で中継し、トークンを追加します。トークンは画面のJavaScriptや送信先のHTTPサーバーには渡しません。

画面ではNode.jsを有効にせず、Electronのコンテキスト分離とサンドボックスを使用します。HTTPレスポンスやユーザースクリプトの実行も、既存の画面・Workerの範囲で動作します。アプリの終了時にはPythonプロセスも終了します。

既存の `python app.py` やDocker版は引き続き利用できます。デスクトップ版を導入しても、既存サーバーへの変更は不要です。

## ソースから開発・ビルド

開発と配布物のビルドにはNode.jsとPythonが必要です。利用者向け配布物には両者の実行に必要なものを同梱します。PythonバックエンドはPyInstallerで固めるため、対象OS・CPU上でビルドします。

```bash
npm ci
python -m pip install -r desktop/requirements-build.txt
```

開発用ウィンドウは次のコマンドで起動します。Python実行ファイルを指定する場合は `MINIPOST_PYTHON` にパスを設定します。

```bash
npm start
```

配布物のビルドと起動確認をまとめて行います。

```bash
npm run desktop:build
```

Linuxでデスクトップセッションがない環境では、GUI確認にXvfbを使用します。ビルドと起動確認を分ける場合は次の手順です。

```bash
npm run desktop:backend
npm run desktop:package
xvfb-run -a python ci/build_desktop.py --stage smoke
```

アプリの生成先は `release-build/`、起動確認を通過した配布ファイルの格納先は `release-files/` です。macOSとWindowsでは `npm run desktop:smoke` でGUI確認のみを再実行できます。

デスクトップ本体は `desktop/main.cjs`、ローカル通信プロセスは `desktop/server.py`、パッケージ設定は `electron-builder.yml` にあります。配布ビルドとリリースは `.github/workflows/desktop-release.yml` で実行します。

バックエンドを個別に検証する場合は、次のテストを実行します。

```bash
python -m unittest discover -s tests -p test_desktop.py -v
```

`MINIPOST_TEST_BACKEND` にビルド済みバックエンドの実行ファイルを指定すると、同じテストをその実行ファイルに対して実施します。起動、実際のHTTP送信・バイナリアップロード、保存と再起動、認証とオリジンの検査、終了時の待受停止を確認します。

## リリースの検証

配布物を作成するだけでなく、OSごとにパッケージしたアプリを起動して画面・API接続・Worker・保存領域を確認します。別プロセスで再起動して保存データを読み戻し、画面のスクリーンショットと結果をGitHub Actionsの成果物へ残します。

公開ファイルのSHA-256はリリースの `SHA256SUMS.txt` で確認できます。これにより、ダウンロードしたファイルが公開された配布物と一致するかを確認できます。

### 次のリリースを作成する

`package.json` の `version` を更新し、`npm install --package-lock-only` でロックファイルも更新してmainへ反映します。リリースワークフローがそのバージョンをビルド・検証し、成功した配布物をGitHub Releasesへ公開します。既に公開済みのバージョンは上書きしません。

同じワークフローは `v1.0.0` 形式のタグまたはActionsの手動実行からも起動できます。タグのバージョンと `package.json` のバージョンは一致させてください。
