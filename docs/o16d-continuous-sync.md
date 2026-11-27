# O-16D 継続同期・訂正反映・復旧

実施日: 2026-10-31（Asia/Tokyo）。同期エンジンを実装し、実アカウントの初回取得・再取得・token自動更新・Windowsタスク経由の実行に成功した。本人の全履歴置換指示により2026-05-13〜2026-10-31の172暦日へ拡張し、取得・本番採用・切戻し確認を実施した。常駐先はこのWindows PC。

## 実装と同期の単位

`server/withings/sync.ts` と `scripts/withings-sync.ts` を追加した。

1. 未取得履歴の全日、直近3日、過去の巡回1日、`getsummary lastupdate` が示す訂正対象日を取得候補とする。
2. 訂正前のsummary IDも照合し、日付が移った記録は新旧の日を再取得する。
3. 東京の暦日単位でsummary・24時間以内のsleep detail・活動値を取得する。心拍/呼吸/SDNN1/RMSSD/品質は詳細と同時に取得する。
4. ページごとにrawを保存し、`more/offset` が示す次ページへ進む。同じページやoffsetの反復、未知のmore、上限100ページ、保存失敗は未完了として停止する。
5. 1回の処理は標準7日まで。完了した日をjournalに記録する。途中失敗ではその日を再取得し、既に完了した日はhash検証後に再利用する。
6. 全候補日が完成したら、以前の有効版の対象日だけを置換する。過去の全raw版を混ぜて入力しない。日境界へclipしてから全有効区間を再正規化し、18時境界のブロックを再計算する。
7. 検証済みsnapshotと生体指標・活動の別ファイルを保存した後、`current.json` を原子的に切り替える。この時点でのみ更新cursorと巡回位置を進める。

`lastupdate` は保存済み`modified`を基準に5分巻き戻し、同期開始時刻を超えて進めない。これは[Withings公式のlastupdateガイド](https://developer.withings.com/developer-guide/v3/tutorials/how-to-compute-lastupdate/)を踏まえた設計。日次活動の過去訂正は直近再取得と巡回で確認するため、睡眠の差分検出より遅れる場合がある。

Sleep summaryのoffset入力は[公式OpenAPI](https://developer.withings.com/openapi.yaml)の記載に不整合がある。実データでは今回ページ分割が発生していない。offsetを無視して同じページを返すサーバーに対しては繰り返しを検出し、完了扱いにしない。複数ページと途中失敗は合成テストで確認した。

## 重複・訂正・削除

- 同じ日に再取得したrawを追加採用せず、日ごとに一つの有効版を選ぶ。同じ内容なら、取得版のパスを除いた正規化内容hashは変わらない。
- stageの変更、区間の変更は再正規化へ反映し、旧版の区間を残さない。隣接日のrawが持つ境界外区間は混入させない。
- rawの変更履歴はprivate領域に保全する。現行の選択と履歴保管を分けている。
- 成功した空応答だけで既存の睡眠や活動を消さない。既存の生体指標が丸ごと欠けた場合も保留する。`empty-replacement-needs-review`、`empty-activity-needs-review`、`missing-biomarkers-needs-review` をstatusへ記録する。
- 削除や日付移動で旧日が完全に空になる場合は、本人アプリなどで訂正内容を確認してから `--accept-empty YYYY-MM-DD` を明示する。このオプションは指定日の欠落置換を許可するため、通常の定期実行には付けない。
- 未知stage、値の競合、同型複数機器の識別不能は自動で推測せず、完成済みsnapshotを維持する。

## 通信断・中断・認証

読み取りAPIは既存clientの上限付き再試行を使い、HTTP 429/5xxやAPI 601等を扱う。通常要求間隔は最低700ms。長いRetry-Afterは短縮して即時再試行しない。失敗後は次の定期実行がjournalから再開する。

同期の排他にはlocalhost:8789のTCP所有権を使用し、異常終了時もOSが解放する。二重起動は拒否する。token更新の排他は既存のcredential lockを使い、ローテーション応答の喪失を安易に再試行しない。

token更新の直前に秘密領域へjournalを置く。更新応答の不明・保存失敗では再認可が必要な状態にし、新たなtoken更新を停止する。本人の再接続が成功すればjournalを解除する。credential lockが残っている場合も、稼働プロセスと更新状態を確認してから復旧する。同期用TCP lockとcredential lockは役割が異なる。

`status.json` と `withings:sync-status` で、最終試行・取得成功・処理完了・最新測定・pending日数・未取得履歴日数・再認可要否・失敗理由を区別する。測定日時は健康情報になり得るためstatusもprivate領域へ保存する。

## 保存先

`server-data/withings/sync/` はGit除外済み。Windowsでは本人SIDのACL、他OSではprivate directory権限を適用する。

| 保存物 | 用途 |
| --- | --- |
| `runs/<uuid>/` | APIページ、日単位bundle、正規化入力、生体指標、活動値 |
| `pending.json` | 再開する日一覧、完成済み日のraw参照とhash、未公開cursor |
| `current.json` | 有効な日別raw版、完成snapshot ID、公開済みcursor、内容hash |
| `processed/snapshots/` | 完成マーカーとdataset hashで検証済みの睡眠snapshot |
| `status.json` | 運用状態と鮮度 |

途中生成snapshotが残っても、`current.json` から参照されるものだけが採用候補になる。保存直後の中断でも旧版を読める。`current.json` 切替後・journal削除前の中断は、revisionを照合して既に完了した処理だと認識する。

### 完成スナップショットの保持

同じ原本を再取得した日は、参照先を維持する。処理結果が同一で現在のスナップショットが検証に通れば、その版を使い続ける。同期の進捗と処理完了時刻は毎回更新する。旧形式の状態から初めて同期したときは、再利用の基準となる版を1つ作る。

Withingsの完成スナップショットは、`current.json` が指す現行版1件を保持する。同期ロック中に新しい版を検証し、参照先を切り替えてから旧版を削除する。切り替えの途中で中断した場合は、同期が完了するまで複数の版が残ることがある。整理に失敗した場合は `withings:sync-status` の `snapshotCleanupPending` が `true` となり、次の同期完了時に再試行する。Appleヘルスへの切り戻し用スナップショット、`runs/` の原本と監査記録は保持する。監査記録にある旧版のIDは、当時の記録として残る。

## 操作

```powershell
# 初回: 開始日を指定。--drain は最大20バッチまで取得・再開する
npm run withings:sync -- --from YYYY-MM-DD --drain

# 通常の1回同期 / 状態
npm run withings:sync
npm run withings:sync-status

# 過去へ開始日を拡張（既存データを保持）
npm run withings:sync -- --from YYYY-MM-DD --drain

# Windowsタスク登録・起動（採用する常駐先でのみ行う）
powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/install-withings-sync-task.ps1 -StartNow
```

開始日は初回より過去へ拡張できる。縮小によるデータ除外はしない。未完了batchがある時の開始日変更は拒否するため、元のbatchを完了してから変更する。新しい開始日へのbackfill途中でも引数なしで再開できる。履歴の最大範囲は10年相当で、実データでは172暦日の取得と中断再開を検証した。

Windowsタスク名は `Sleep Compass Withings Sync`。10分ごととログオン時に、非表示・一般ユーザー権限で実行する。Interactiveのためログアウト中は動作せず、PCスリープ中も取得できない。再ログオン/復帰後の次回実行で追いつく。未実施のOS再起動や長期常駐を検証済みとはしない。

停止は `Disable-ScheduledTask -TaskName 'Sleep Compass Withings Sync'`。登録解除は `scripts/uninstall-withings-sync-task.ps1`。このタスクだけを対象とし、既存アプリやCloudflareタスクへ影響を与えない。全履歴取得後に再有効化した。

別端末へ移す際は、旧同期を停止したうえでローカルの秘密領域と同期状態を保護して移す。複数端末で同じrefresh tokenを同時更新しない。端末間の分散排他は今回の範囲に含まれない。

## 検証結果

- 実接続: 比較済み範囲から当日までを分割取得し、再開して完成snapshotを保存。別CLIで再同期し、内容hashが同一であることを確認した。
- 新しい測定: Cの取得後に到着した測定を取得した。
- 認証: 期限切れtokenの自動更新、保存、新tokenでのAPI成功を確認した。
- タスク: Windowsタスクの実行が終了コード0で成功し、再同期の内容hashは不変。履歴拡張中は一時停止し、取得後に再有効化した。
- 回帰: `npm test`、build、lintが成功。追補変更には対象テストを再実行する。
- 合成/障害注入: 再取得、過去ステージ訂正、直近窓より古い訂正、通信断、ページ失敗、公開前/公開後の中断、hash不整合、欠落の誤採用防止、履歴拡張と再開、排他をテストした。子プロセスの実際の強制終了でもTCP lockが解放されることを確認した。

本人のWithings測定記録を試験目的で編集せず、過去訂正と通信断は合成APIで検証した。PC全体のネットワーク切断やOS再起動は行っていない。本番APIはWithingsの完成snapshotを参照する。ブラウザーで分割睡眠表示を確認した。

## 残る作業

長期運転、自然な過去訂正、実データでの複数ページは引き続き観測対象とする。

## 全履歴の切替（本人の追加指示）

既存保存履歴を含む2026-05-13〜2026-10-31を取得した。privateなcutover-audit.jsonでは、取得範囲外の旧日付0、旧睡眠のある日の欠落0、旧睡眠区間だけに存在する時間0。5暦日にAPI側の追加区間があり、件数だけでなく区間被覆で評価した。

日別の生体指標を逐次集計し、全期間の点列を同期ごとに複製せず、points-manifest.jsonから不変の日別rawを参照する。点数と意味内容のSHA-256を保存し、指標は再生成可能。心拍はbpm、呼吸は回/分、HRVはSDNN1（60秒窓、ms）。RMSSDと品質は別保存。距離はm、活動エネルギーはkcalで、元ソース情報も保持する。Withings経由の活動にはHealthKit由来の値が含まれ得る。

切替コマンドは npm run withings:cutover -- --audit / --activate / --rollback。5〜10月のAPI応答がwithings_api由来であること、rollback後は旧health_auto_export_jsonへ戻ること、再activate成功を確認。旧raw/snapshotは復旧用に保全し、画面の採用データは混ぜない。全履歴取得中の実プロセス中断でも完了済み日を再利用して再開した。

本番APIはSleep Compass Local RuntimeタスクでNodeを直接起動する。旧npm/concurrently親だけが停止してAPI子が残る問題を避ける。Withings採用時は旧フォルダー監視と起動時raw走査を停止し、同時API要求での同一snapshot重複読み込みも抑止した。旧タスクXMLはprivate領域に保全した。
