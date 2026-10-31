# O-16C 正規化・既存経路比較

実施日: 2026-10-30。O-16CのNormalizer、隔離snapshot、実データ比較を実装した。本番切替と継続同期はO-16D/Eで行う。

## 実装

- `processor/withings.ts`: Unix秒をUTC時刻へ変換し、stateをcanonical sleepへ対応。Lightは表示上Coreとし原stateを保持する。手動入力、モデル、provider、rawファイル参照を残す。
- 重なる取得窓は区間の和集合で統合する。同じstateの部分重複も二重加算しない。未知state・離床は睡眠にせず、異なるstateが競合した部分は隔離する。
- 同一モデルの複数機器をサマリーで検出した場合、識別できない詳細を隔離する。現在のCLIは本人の単一ローカル接続用。複数アカウント運用では明示的なアカウント名前空間が必要。
- 心拍・呼吸・SDNN1・RMSSD・HRV品質を別指標として正規化する。同一ソース/指標/時刻の重複を除き、値が競合すれば隔離する。HRVの0は保持し、品質確認フラグを付ける。存在しない指標を0で補わない。
- `processor/withingsHealthComparison.ts`: 活動値を歩数・m・kcalへ統一し、brand/model/trackerの由来を保持する。旧データのkm/kJを換算し、日・ソース別に比較する。複数trackerは合算しない。
- `processor/withingsSnapshot.ts`: 既存Processed Data schemaの検証を通る睡眠snapshotを生成する。正規化入力のhashと、ブロックから参照可能なcanonical record IDを保存する。
- `scripts/withings-compare.ts`: raw hashを検証し、同じ暦日期間に切り揃え、API/Apple Healthの別snapshotと比較結果を生成する。元の本番snapshotや採用設定へ書き込まない。

## 再現方法

```powershell
npm run withings:compare -- --probe server-data/withings/probe/<run-id> --from YYYY-MM-DD --to YYYY-MM-DD
```

取得済みprobeの範囲内、最大7日。ネットワークや再認可は不要。旧データは既存Health Import設定のwatchDirから読む。Asia/Tokyoの暦日0時で比較範囲を切り、Processorの睡眠日は従来どおり18時境界とする。このため端の睡眠日は部分日となり得る。月跨ぎは合成データで検証した。

出力はGit除外済み・本人のみアクセス可能な `server-data/withings/comparison/<run-id>/`。

| ファイル/ディレクトリ | 内容 |
| --- | --- |
| `comparison.json` | ステージ別の一致・差分秒数、ブロック、分割睡眠、重複、指標件数と活動値比較 |
| `evidence.json` | API raw・旧エクスポート・probe manifestのhash |
| `withings-points.json` | 単位・測定方式・raw参照付き生体指標 |
| `withings-activity.json` | 日別活動値と測定元、競合診断 |
| `withings/`, `apple-health-withings/` | 正規化入力と各経路の検証済みsnapshot |
| `complete.json` | 両snapshotの保存が完了したこと。比較一致や本番移行完了を意味しない |

個人の測定値はこのprivate出力だけに保存し、Git・monitor artifactには登録しない。失敗した実行にはトップレベルのcomplete markerがないため採用しない。

## 実データで確認したこと

Bで取得済みの7日間を使用し、同期間のApple Healthエクスポートと比較した。

| 対象 | 結果 |
| --- | --- |
| 睡眠中の時間帯 | APIのみ・旧経路のみの差分なし |
| Light/Core、Deep、REM | それぞれの区間の和集合が完全一致 |
| 分割睡眠 | ブロックの開始・終了・睡眠日・分類・durationが全て一致 |
| summary照合 | 比較範囲に完全に含まれる7セッションで3ステージの合計が一致。Bの8セッションのうち1つは比較境界で切れるためこの判定から除外 |
| 覚醒 | summary内の区間は完全一致。APIにはsummary外の覚醒区間もある。取得結果として保存し、睡眠合計へ加えない |
| 同じrawを二重入力 | 正規化した睡眠・指標の件数、値、IDが変化しない |
| 両経路を混在させた診断 | 重複ブロックが除外され、採用ブロック間の重なりなし。部分重複の保留なし |
| 取得・正規化診断 | 今回の対象では失敗要求、不完全ページ、未知state、競合隔離なし |

既存Processorは30分以内の間隔を同じブロックへまとめ、その開始から終了までをdurationとする。これは「実際にasleepだった区間の和集合」と異なる。比較では両方を分けて評価し、Cで既存の表示上の定義を変更していない。覚醒レコードは保存するが、既存Processorの睡眠ブロックのステージ列には組み込まれない。

## 生体指標・活動の差と採用方針

| 指標 | 今回の比較・扱い |
| --- | --- |
| 心拍 | APIの点サンプルと、旧経路のAvg/Min/Max行では件数が異なる。集計窓が同一だと確認できないため値の一致判定はしない。旧経路には別機器由来の心拍もある |
| 呼吸数 | APIで取得。対象の旧エクスポートには比較可能な呼吸数行なし。旧側の欠測を0とは扱わない |
| HRV | APIのSDNN1とRMSSD、品質を個別保持。旧経路の汎用HRVには測定窓の情報がなく、同一指標として結合・平均しない |
| 歩数 | 日別換算後、7日中5日は一致。他の日は差分を残す |
| 距離 | 単位をmに統一しても全日で差がある |
| 活動消費 | kJ→kcal換算後も多くの日で差がある |

活動のAPI側はHealthKit由来（brand 18）で、APIへの切替だけではApple Health依存を解消しない。旧活動行はsourceが空欄のためunknownとして保持した。供給元、集計、同期時点の違いが考えられるが、差の原因はまだ確定していない。活動の自動置換はしない。

本番に向けた方針は、**睡眠について完全取得・検証済みの対象期間をWithings APIへ明示的に切り替え、その期間の同じWithings測定のApple Health経路を採用候補から外す**こと。欠測区間だけを暗黙に旧経路で埋めず、取得不完全なら以前の完成snapshotを維持する。異なる機器のデータは別ソースとして扱う。今回の混在実験の重複判定やsourceKeyの辞書順を、本番の経路選択の代わりに使わない。この選択設定と原子的な切替はD/Eで実装する。

生体指標は方式を失わないsidecarに保存した。既存の汎用HRVへ押し込まず、検証用snapshotのhealth-metricsは空にしている。現在のUI/cache形式への追加とversion更新は、指標の表示定義を確定する本番統合時に行う。

## 検証と残る工程

`npm test`、`npm run build`、`npm run lint` は全て成功。Cの合成テストは15件で、部分重複・競合・未知値・手動・欠測/0・機器区別・分割睡眠・18時境界・月跨ぎ・再入力・別取得版の再正規化・単位換算・snapshot整合性を対象とする。実データ比較CLIも両snapshotとcomplete markerの保存まで成功した。

訂正は別の取得版を単独で正規化することで旧区間が残らないことを確認した。過去訂正の自動発見・保存済み版の置換・削除・ページング・長期運転はDで実装・検証する。Cの結果は今回の期間と機器についての証拠であり、全履歴・複数アカウント・複数同型機器の移行合格ではない。
