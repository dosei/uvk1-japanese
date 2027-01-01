# Offline build of RxJa Tools

RxJa Tools のオフライン版（file:// で動くコピー）を作る道具一式。

## 背景

Chromium は file:// なページでは **ES module を読み込まず**（CORS、origin "null"）、**fetch() も拒否**する。そのため「ブラウザでページを保存」したコピーでは、classic script で動くライブビューアだけが動き、module で読み込んでいるメモリーチャンネル編集などのボタンが一切反応しない（実報告あり）。

そこで公開済みリリースごとに、次を同梱した zip を Releas に添付する:

- 4本の RxJa モジュール（`rxja-ja/mem/fm/install.js`）を esbuild で **1本の classic script** にバンドルしたもの（`js/rxja-offline-bundle.js`）
- ツールが普段 fetch するファイル（プリセット2件、`firmware/index.json`、そのリリースの `f4hwn.rxja.bin` / `ja_res.bin` / `RxJaFM.app`）の **base64 埋め込み**（`js/rxja-offline-data.js`）

埋め込みの受け皿は `web/js/rxja-offline.js`（`window.RxJaOffline`）。Pages 版にも常時ロードされるが空なので、挙動は従来どおり全部 fetch になる。

## ビルド

```sh
cd ~/vscode/uvk1-japanese/F4HWN
python3 tools/offline/build.py            # 最新リリースを同梱、staging のみ
python3 tools/offline/build.py --zip      # zip も作る
python3 tools/offline/build.py --tag rxja-vX.Y.Z --zip
```

- 出力は `tmp/offline-build/`（staging: `rxja-tools-offline/`、zip: `rxja-tools-offline-<版>.zip`）
- `gh`（認証済み）と `npx`（初回のみネット）が必要。esbuild の版は build.py 内で固定
- 埋め込むリリースは**1つだけ**（zip が大きくならないように）。古い版は Web 版を使う運用

## 検証

```sh
# オフライン版（zip を展開したコピーに対して実行するのが本番同等）
node tools/offline/smoke.mjs tmp/offline-build/zip-test/rxja-tools-offline rxja-v4.1.3

# ソース（Pages 相当: module + fetch）を http サーバで
cd web && python3 -m http.server 8931 --bind 127.0.0.1 &
node tools/offline/smoke.mjs web '' online 8931
```

smoke は file:// でページを開き、モック無線機（`tools/memedit-test/mock-serial.js`）に対して
メモリ読み書き・FM読み込み・プリセット取込・インストーラ版一覧・日本語データ・ファーム読み込みを
一通り実行する。**メモリ読み書きは、壊れていた当のボタンの動作確認そのもの**。

## リリースへの添付

```sh
python3 tools/offline/build.py --zip
gh release upload <tag> tmp/offline-build/rxja-tools-offline-<版>.zip --repo dosei/uvk1-japanese
```

zip 作成前に smoke を通すこと（上記）。Pages 版の検証は省略可（ソースは共通で、
`rxja-offline.js` が空のときの挙動は従来と同一）。

## 制限

- F4HWN / 純正ファームのカタログ一覧（GitHub API 参照）はオフラインでは出ない。
  「ファイルを選ぶ」からのローカル .bin は使える
- 埋め込みデータの SHA-256 は `firmware/index.json` に入れており、ツールが書き込み前に照合する
