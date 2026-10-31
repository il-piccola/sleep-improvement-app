# O-16 Withings API詳細仕様

確認日: 2026-10-30（日本時間）。対象はSleep Compassの移行に関係するPublic Health Data API。物流・アカウント作成・RPM専用APIは対象外。

公式仕様に記載された契約と、O-16で採用する防御的な設計を分けて記す。この文書は公開仕様調査時点の記録であり、その後の本人認可による実レスポンス確認結果は[接続検証状況](./o16-withings-connection-validation.md)を参照。本人アカウントでは基本睡眠に加え心拍・呼吸・HRV・スコアを取得できたため、一覧上のプラン制約をそのまま本人の取得不可と解釈しない。

## 1. 参照仕様と優先順位

- [公式OpenAPI](https://developer.withings.com/openapi.yaml): OpenAPI 3.0.3、info.versionは2.0。endpoint/action、引数、応答schemaの確認元。
- [APIリファレンス](https://developer.withings.com/api-reference/): operationIdで参照できる表示版。
- [認可URLとscope](https://developer.withings.com/developer-guide/v3/integration-guide/public-health-data-api/get-access/oauth-authorization-url/)
- [トークン寿命](https://developer.withings.com/developer-guide/v3/integration-guide/public-health-data-api/get-access/access-and-refresh-tokens-no-recover/)
- [署名手順](https://developer.withings.com/developer-guide/v3/integration-guide/public-health-data-api/get-access/sign-your-requests/)
- [機器・プラン別データ一覧](https://developer.withings.com/developer-guide/v3/data-api/all-available-health-data/)
- [通知購読](https://developer.withings.com/developer-guide/v3/integration-guide/public-health-data-api/data-api/notifications/notification-subscribe/)、[通知カテゴリ](https://developer.withings.com/developer-guide/v3/integration-guide/public-health-data-api/data-api/notifications/notification-content/)、[配送・再送](https://developer.withings.com/developer-guide/v3/integration-guide/public-health-data-api/data-api/notifications/notification-overview/)

取得したOpenAPIをUTF-8ファイルとして保存した際のSHA-256: `9e9accd01d4ba8716370b0ed1a7acc4912d8eafe779243002a69ad55c8c0c4c4`。これは確認した仕様を識別する値で、将来の仕様の固定保証ではない。

`llms.md` の概要には通知カテゴリの誤った対応例があるため、実装根拠は個別API・通知ページ・機器一覧とする。以下の例は説明用で、本人データやAPI実行結果ではない。

## 2. 共通通信契約

| 項目 | 契約 |
| --- | --- |
| API origin | `https://wbsapi.withings.net` |
| 操作指定 | 原則POST。同じpathの操作をフォームの `action` で選ぶ |
| 本文 | 公式cURL例は `application/x-www-form-urlencoded`。JSON文字列をそのまま送る実装にはしない |
| 認証 | データAPIは `Authorization: Bearer ACCESS_TOKEN` |
| 応答 | JSONの `status` と `body`。成功は `status=0` |
| 日時 | `startdate/enddate/lastupdate/modified` はUnix秒。JavaScriptのミリ秒と区別 |
| 日付 | `startdateymd/enddateymd/date` は `YYYY-MM-DD` |
| 指標指定 | `data_fields` はカンマ区切り。返却を必要とする項目を明示する |
| レート | 通知ガイドでは標準アプリ全体120リクエスト/分 |

HTTP 200とAPI成功は別判定。空のデータ、無権限、トークン失効、通信失敗も別状態として扱う。エラーの `body` に成功時schemaを強制しない。

OpenAPIではPOST引数が `in: query` でも公式コード例はフォーム本文を使う。O-16は公式例のフォーム方式を初期契約にし、接続試験で検証する。API URL末尾の空白は送信しない。

## 3. OAuthと接続解除

### 3.1 認可

GET `https://account.withings.com/oauth2_user/authorize2`

| 引数 | 必須 | 内容 |
| --- | --- | --- |
| `response_type` | はい | `code` |
| `client_id` | はい | 登録したアプリID |
| `redirect_uri` | はい | アプリに登録したcallback。コード交換時も同じ値 |
| `scope` | はい | カンマ区切り |
| `state` | はい | O-16では一度限りのランダム値をセッションに結び付けて検証 |
| `mode` | いいえ | デモ利用時のみ `demo` |

必要scope: 睡眠・活動は `user.activity`、機器一覧は `user.info`。体重等の測定は `user.metrics`、入床・離床の通知は `user.sleepevents`。通知カテゴリページに `users.activity` とある箇所は認可ページの正式名 `user.activity` と一致しないので、そのままscopeへコピーしない。

認可コードの有効期間は30秒。サーバーcallbackで直ちに交換する。callbackまでのCloudflare Accessログインがこの時間を消費しない構成を検証する。PKCEやrefresh rotationの再試行保証は今回の公開schemaに記載がなく、利用可能と仮定しない。

### 3.2 トークン交換と更新

POST `/v2/oauth2`、`action=requesttoken`。

| 方式 | 共通引数 | コード交換 | 更新 |
| --- | --- | --- | --- |
| client secret | `action,client_id,client_secret` | `grant_type=authorization_code,code,redirect_uri` | `grant_type=refresh_token,refresh_token` |
| 署名 | `action,client_id,nonce,signature` | 同上 | 同上 |

署名方式では `/v2/signature` の `getnonce` に、`action,client_id,timestamp,signature` を送る。最初の署名対象は `getnonce,CLIENT_ID,UNIX_SECONDS`。nonce取得後は `requesttoken,CLIENT_ID,NONCE` をclient secretを鍵としてHMAC-SHA256化し、16進文字列にする。区切りはカンマ。全フォーム項目を無条件に署名対象へ追加しない。nonceは一度限り。

成功時に保存するものは `userid,access_token,refresh_token,expires_in,scope,token_type`。返却される `csrf_token` があっても自アプリのOAuth `state` 検証の代わりにはしない。

access tokenは3時間、refresh tokenは1年。更新時に両方を置換する。旧refresh tokenは新規発行から8時間または新access token使用で失効する。実装では `expires_in` に基づく期限、更新ロック、暗号化またはOS保護下の永続保存、ログの秘匿化を行う。新tokenの保存前にデータAPIで使わない。

更新リクエストのタイムアウトは、サーバーでは成功している可能性がある。旧refresh tokenを無制限に再送しない。並行更新を止め、保存済みの版と応答を確認し、回復できなければ再認可にする。

### 3.3 接続解除

OAuthの解除はPOST `/v2/oauth2`、`action=revoke`、`client_id,nonce,signature,userid`。通知の `/notify action=revoke` は通知購読の解除であり、OAuth解除と異なる。ユーザーが解除した場合のraw履歴の保持・削除は別のアプリ方針として決める。今回はどちらも実行していない。

## 4. Sleep Get 詳細時系列

operationId: `sleepv2-get`。POST `/v2/sleep`。

必須は `action=get,startdate,enddate`。任意は `data_fields,meastypes`。ただし睡眠APIの `meastypes` 説明には体重等の一般例が入り、睡眠向けの有用な選択肢が明確でないため、O-16では当初使わない。

```text
action=get
startdate=START_UNIX_SECONDS
enddate=END_UNIX_SECONDS
data_fields=hr,rr,sdnn_1,rmssd,hrv_quality
```

この全項目指定は権限が確認できた場合の例。無権限項目を要求した際の拒否・省略動作は未確認で、実際は利用可能な項目だけを選ぶ。

冒頭仕様は最大24時間。それを超えても開始から24時間のみ返る。日付範囲や `lastupdate`、`offset` はこの操作の引数として定義されていない。初回も更新再取得も時間窓へ分割する。

応答は `body.model` と `body.series`。series要素に `startdate,enddate,state,model,model_id` と指標が定義される。ただしschemaのseriesはobject表記で、複数区間の配列としての実際のwire形状は本人/デモレスポンスで固定する。型の不一致を黙って空配列へ変換しない。

| state | 意味 | O-16の扱い |
| --- | --- | --- |
| 0 | awake | 覚醒。睡眠合計から除外 |
| 1 | light | 表示上の既存Coreへの対応は可能だがrawのlightを残す |
| 2 | deep | 深睡眠 |
| 3 | rem | REM |
| 4 | manual | 手動入力フラグを保持。自動測定の詳細ステージにしない |
| 5 | unspecified | 詳細不明の睡眠 |
| 15 | out of bed | 睡眠から除外。特定プランが必要 |
| その他 | 未知 | rawを保持して警告。既知ステージに推測変換しない |

| data_fields | 値・単位 | 注意 |
| --- | --- | --- |
| `hr` | bpm | Unix秒の文字列キーと値のmap |
| `rr` | breaths/min | 同上 |
| `snoring` | 秒 | いびき時間。音声データではない |
| `sdnn_1` | ms、1分のNN標準偏差 | 活動詳細の `sdnn1` とは綴りが違う |
| `rmssd` | ms、数秒の連続差からのRMSSD | SDNNと別指標 |
| `hrv_quality` | quality score | 値域・採用閾値が未記載。閾値を発明しない |
| `mvt_score` | 0〜255 | 分単位の動き。対象機器・地域の制限あり |
| `chest_movement_rate` | events/min | `rr` と同一指標にしない |
| `withings_index` | 呼吸イベント/時間 | Sleep Rx向け。算出には5時間睡眠の条件 |
| `breathing_sounds` | 秒 | 呼吸音が追跡された時間 |

時刻mapはキーを数値化してソートする。等間隔を仮定せず、欠測を前方補完しない。`get` にはセッションidや機器IDフィルターが定義されていないため、サマリーから特定セッションを再取得しても、返却詳細がそのセッション専用とは限らない。時間・機種の対応と複数機器重複を実測する。

## 5. Sleep Getsummary

operationId: `sleepv2-getsummary`。POST `/v2/sleep`、`action=getsummary`。

- 初回・期間照合: `startdateymd,enddateymd`。
- 更新検出: `lastupdate`（Unix秒）。日付範囲と同時指定しない。
- 任意: `data_fields`。
- 応答: `body.series[]`、`body.more`、`body.offset`。
- **応答にはoffsetがあるが、同operationの引数一覧にoffsetがない。** ページングの実動作は未確定。

共通メタデータは `id,timezone,model,model_id,startdate,enddate,date,created,modified,hash_deviceid,completed,data`。`completed` はbooleanだが説明が空で、確定後に変更がない保証はない。O-16ではfalseの再取得を提案するが、その意味を実測確認する。

保存キーは候補として `userid + id`。その安定性・訂正時のid変化は未確認。日付だけでは同日の分割睡眠を区別できない。`date` は測定/入力日という説明で、必ず起床日という契約ではない。

### 5.1 サマリー指標

| 分類 | フィールド | 定義・注意 |
| --- | --- | --- |
| 睡眠 | `total_sleep_time` | Light+Deep+REM合計、秒 |
| ステージ | `lightsleepduration,deepsleepduration,remsleepduration` | 各合計、秒 |
| 外部睡眠 | `asleepduration` | 外部ソースの睡眠。仕様上この場合のステージ合計はnull |
| 在床 | `total_timeinbed` | 在床合計、秒 |
| 効率 | `sleep_efficiency` | 睡眠時間/在床時間。比率を保持し、表示形式は実値で確認 |
| 潜時 | `sleep_latency,wakeup_latency` | 入床後入眠まで、覚醒後離床まで、秒 |
| 覚醒 | `wakeupduration,waso` | 全覚醒時間と、最初の入眠以降の在床覚醒時間。別指標 |
| 回数 | `wakeupcount,out_of_bed_count,nb_rem_episodes` | 覚醒・離床・REM回数。覚醒回数は離床回数を含まない |
| 心拍 | `hr_average,hr_min,hr_max` | bpm |
| 呼吸 | `rr_average,rr_min,rr_max` | breaths/min |
| HRV | `rmssd_start_avg,rmssd_end_avg` | 開始/終了平均。具体的な窓幅は未記載 |
| いびき | `snoring,snoringepisodecount` | 秒、1分以上続くエピソード数 |
| スコア | `sleep_score` | Withingsのスコア。現行アプリの分割睡眠スコアとは別 |
| 呼吸評価 | `breathing_quality_assessment,breathing_disturbances_intensity` | wellness指標。AHIと別 |
| 呼吸イベント | `apnea_hypopnea_index,withings_index` | 機器・地域・機能有効化・プランの条件あり |
| 動き | `mvt_score_avg,mvt_active_duration` | 0〜255の平均、活動時間（秒） |
| 胸部運動 | `chest_movement_rate_wellness_average/min/max`、`chest_movement_rate_average/min/max` | wellness呼吸値と胸部運動値を区別 |
| 呼吸音 | `breathing_sounds,breathing_sounds_episode_count` | 秒、エピソード数 |
| 温度 | `core_body_temperature_min/max/avg/status` | ℃、statusはunknown/usual/elevated |
| イベント | `night_events` | 種類別の累積差分時刻。下記参照 |
| 非推奨 | `durationtosleep,durationtowakeup` | 新規実装では潜時の新フィールドを優先 |

`night_events` は説明では「種類をキー、秒差分の配列を値とする辞書」。例えば開始時刻T、`{"4":[4860,11640]}` は、離床T+4860とT+16500を示す。二つ目をT+11640としてはならない。種類は1入床、2入眠、3覚醒、4離床、5手動睡眠開始、6手動覚醒開始。種類ごとに独立して累積する。schemaはarray表記のため、実際の型を検証する。

合計値は詳細の照合に使い、詳細欠落を架空ステージで埋めない。サマリーの平均を複数ブロックへ複写して、ブロック内の実測平均として表示しない。

## 6. Activityと機器情報

### 6.1 日次活動

operationId: `measurev2-getactivity`。POST `/v2/measure`、`action=getactivity`。

日付ペアまたは `lastupdate`、任意の `offset,data_fields`。結果は `body.activities[]`。offset引数の説明にはmoreとoffsetの返却がある一方、応答schemaにはactivitiesのみが記載される。実際のページングフィールドを契約試験で確認する。

`steps` は歩数、`distance` はm、`calories` は活動消費kcal、`totalcalories` は安静分を加えたkcal。活動時間の `soft,moderate,intense,active` は秒で、activeはmoderate+intense。`elevation` は階数でありmではない。心拍平均・最小・最大と心拍ゾーン別秒数もある。

メタデータに `date,timezone,modified,deviceid,hash_deviceid,brand,is_tracker,model,modelid`。brandは1がWithings機器/モバイル、18が外部。機種一覧にはHealthKitのiPhone/Apple Watch歩数ソースが明記される。Withings API経由でも外部由来の可能性があり、API化だけでApple Health依存が全て消えるとは限らない。

日次活動が暦日単位なら18時境界の睡眠日へ厳密に組み替えられない。日次値は暦日値として保持するか、必要な指標の活動詳細を取得して再集計する。同日の機器別値が既に統合済みかを確認せず合算しない。

### 6.2 活動詳細

operationId: `measurev2-getintradayactivity`。同path、`action=getintradayactivity`。

`startdate,enddate` は任意だが、指定しない場合は最新データになるので、同期では両方を指定する。24時間上限。任意 `data_fields` を省略すると利用可能な全項目。

応答の `body.series` はUnix秒をキーにしたmap。項目は `steps,elevation,calories,distance,stroke,pool_lap,duration,heart_rate,spo2_auto,rmssd,sdnn1,hrv_quality,core_body_temperature,rr,chest_movement_rate`。睡眠APIの `hr/sdnn_1` と活動APIの `heart_rate/sdnn1` を明示的に変換する。サンプル間隔やdurationの補完を推測しない。

### 6.3 機器一覧

operationId: `userv2-getdevice`。POST `/v2/user`、`action=getdevice`、scope `user.info`。

`body.devices[]` に機器type/model/model_id、deviceid/hash_deviceid、timezone、battery、first_session_date/last_session_dateなど。batteryはhigh/medium/low。MAC・firmware・network等はadvanced partners限定。最終接続時刻は最終睡眠データ時刻とは異なる。

### 6.4 将来の体重等

`measure-getmeas` は `/measure action=getmeas`。`/v2/measure` の日次活動とは区別する。scope `user.metrics`。meastypes、category（1実測/2目標）、Unix秒範囲またはlastupdate、offsetを使う。計測値は `value × 10^unit`。睡眠の心拍取得を体重計のHeart Pulseで置き換えない。

## 7. 機器とプランの制約

公式機器一覧のHTMLで、凡例「Requires the Advanced Biomarkers plan」と各行の `advanced-pack` マーク、機器対応のチェックを確認した。以下は2026-10-30時点の一覧表示であり、既存契約の例外や本人権限の確認ではない。

| 指標 | Sleep / Sleep Analyzer / Sleep Rxの表示 | プラン表示 |
| --- | --- | --- |
| 睡眠時間・在床時間・Light/Deep/REM時間・覚醒回数・潜時・効率 | 3機種に対応マーク | Advanced印なし |
| Sleep Score・いびき時間 | 3機種に対応マーク | Advanced |
| Overnight HRV | Sleep、Sleep Analyzer | Advanced |
| 心拍 | Sleepはwellness、Analyzer/Rxはregulated欄 | いずれもAdvanced |
| Respiratory Rhythm | Sleep、Sleep Rx | Advanced |
| Respiration Rate | Sleep Analyzer | Advanced |
| Movement score | Sleep Analyzer、Sleep Rx | Advanced |
| Sleep Apnea Index / Withings AHI | それぞれAnalyzer / Rx | Advanced |

Trackerでは歩数・距離・カロリーと対応機種のSleep Heart RateにAdvanced印なし。HRVとRRは一覧上ScanWatch 2に対応しAdvanced印あり。Trackerのステージは複数段階をまとめた一行のため、そのチェックだけで全機種がREMを返すとは確定しない。

したがって、O-16は「基本睡眠を取得する接続」と「心拍・呼吸・HRVまで取得する接続」を別に判定する。アプリのWithings+契約とAPIのAdvanced Biomarkers契約を同一視しない。機器の販売地域について日本の既存機器を一覧の米国/EU表記だけで判定しない。

## 8. Webhookの契約

`/notify action=subscribe` に `callbackurl,appli` と任意commentを送る。認証はガイドのBearer方式を使用する案。OpenAPIには署名引数もrequiredと記載されるがaccess_tokenと併用禁止という注記があるため、全引数同時送信はしない。

callbackは公開HTTPS・ドメイン名・80/443番・255文字以内、登録時HEADに2xxを返す必要がある。ガイドに開発時のrestricted mode例外もあるが、本番はこれに依存しない。OAuth callbackとWebhook callbackは別の用途で、要件を混同しない。

| appli | 用途 | 通知の主な内容 |
| --- | --- | --- |
| 44 | 睡眠更新 | userid、startdate、enddate。詳細をAPIから取得 |
| 16 | 活動更新 | userid、date。対象日を再取得 |
| 46 | アカウント変更 | userid、action=delete/unlink/update |
| 50 / 51 | 入床 / 離床 | userid、date、deviceid。睡眠確定ではない |
| 98 / 99 / 100 | 10分ごとの在床状態 | Live Sync契約・有効化が必要 |

通知はフォームPOST。受信後速やかに2xxを返し、取得はキュー処理にする。O-16では通知の永続化後に応答し、重複通知も冪等に処理する。公式案は送信元IPのDNS TXT管理とcallbackの共有secret。署名付きWebhookヘッダーがあるとは仮定しない。

配送ガイドは約5時間で5サイクル、各2回の試行を記載。復旧後に未達分の再配送はなくlastupdate等で補完する。subscriptionが長期失敗で解除されるため、`list` で状態確認する。成功条件の記載にHTTP<400もあるが、実装は明確に2xxとし302ログイン転送で受理扱いにしない。

管理操作: `list` は任意appli、`get/revoke` はcallbackurlと任意appli。`update` は既存callbackurl/appliに加え、new_callbackurl・new_appli・commentのいずれか一つ。通知解除とOAuth解除は別処理。

## 9. エラー処理

以下はHTTPステータスではなくJSON `status` の分類。出典はOpenAPIのResponse Status。

| status | 仕様上の分類 | O-16での対応案 |
| --- | --- | --- |
| 0 | 成功 | bodyを検証・保存 |
| 100〜102、200、401 | 認証失敗 | 有効期限と更新状態を確認。無限refreshしない |
| 201〜213、400など | 引数エラー | 同じ要求を自動反復せず引数を診断 |
| 522 | timeout | 読み取りは上限付き再試行。token更新は応答喪失に注意 |
| 524 | bad state | 同期状態を保持して調査 |
| 601 | too many request | アプリ全体で待機・指数バックオフとjitter |
| 2554 | not implemented | path/actionを確認 |
| その他 | 認可不足/一般エラー等 | statusと秘匿化したメッセージを記録して分類 |

HTTP 429・5xx・DNS失敗・JSON不正も別途扱う。Retry-Afterがあれば尊重するが、常に返る保証は確認できない。権限不足で返らない指標を0として埋めない。最後の成功snapshotは取得失敗で空に置き換えない。

## 10. 同期アルゴリズム案

1. 認可後に機器とscopeを保存。取得可能なフィールドを少量試験する。
2. 初回サマリーは小さい日付範囲で履歴を取得する。関連する詳細を24時間以下で取得する。取得期間の境界を重ね、同じ区間を重複採用しない。
3. 通常はサマリー/活動のlastupdateから更新を発見。対象詳細を再取得して旧版と置換する。
4. lastupdateは少し巻き戻す。全ページとraw保存の完了までカーソルを進めない。同期開始時刻をwatermark候補にし、同期中更新の取り逃しを防ぐ。
5. サマリーのid、modified、取得payloadのhashを保持。raw履歴と有効データを分ける。
6. 新旧の開始終了両方からProcessorの再計算範囲を求める。18時境界・月跨ぎ・ブロック結合・重複判定を含める。
7. 削除のtombstoneが確認できないため定期的に期間照合する。ただし一時的な空応答だけで削除確定しない。
8. 取得/保存/処理の成功時刻を別々に監視。Withings同期前の遅延と自アプリの停止を区別する。

APIの終了境界がinclusiveかexclusiveか、lastupdateが厳密な「より後」か「以上」か、ページング中のsnapshot一貫性は公開仕様では確定できない。重複取得と冪等反映で備え、実データ試験で確認する。詳細取得時の区間切り詰めがある場合は、単純な開始終了ハッシュだけでは重複を消せないため区間の統合が必要。

## 11. 公開仕様の不整合と接続試験

| 問題 | 実装前の確認 |
| --- | --- |
| Sleep getは24時間、応答説明に7日 | 24時間以下で開始。サマリーは保守的に小期間に分割 |
| Getsummaryにmore/offset応答、offset入力なし | offsetの受理、次ページが変わること、全件照合。未確認なら取得完了と報告しない |
| Getactivityはoffset入力あり、more/offset応答schemaなし | 実応答に合わせてschemaを確定 |
| Sleep seriesがobject、night_eventsがarray表記 | 実JSON構造をfixture化して固定 |
| 条件付き引数が全てrequired | 説明の排他条件に従い手書きvalidatorで検証 |
| completedの意味・idの安定性が未説明 | 同じ睡眠の同期前後・手動修正前後を比較 |
| quality値域・計測間隔・HRV平均窓の未説明 | rawを保持。比較・品質判定に独自閾値を使わない |
| 通知説明の「no REM」とSleep APIのREM項目 | 通知本文を睡眠データの代用にせず、APIの値を確認 |
| 機器一覧と個別フィールド説明の対応差 | 本人の機器・地域・契約に対し実際の権限を確認 |
| 多機器のSleep詳細に機器IDフィルターがない | 時間重複・model情報・サマリーとの対応を検証 |

試験ケースは認可拒否、state不一致、30秒失効、token更新競合、通信断、601、ページ途中失敗、境界の連続睡眠、昼寝、同日複数睡眠、過去訂正、同期間再取得、未対応フィールド、外部ソース、連携解除、Webhook HEAD/重複/取り逃しを含む。試験用の健康データは公開リポジトリへ入れず、fixtureは匿名化または合成する。

## 12. 変更追跡

公式の変更確認環境は `https://staging-wbsapi.withings.net`。任意 `staging_release_date` を指定できる。これは将来変更の確認環境であり、架空データだけのsandboxと同一視しない。[変更テスト](https://developer.withings.com/developer-guide/v3/maintain-your-integration/test-upcoming-changes/)

変更案内とメール購読は[公式変更追跡ページ](https://developer.withings.com/developer-guide/v3/maintain-your-integration/track-changes-on-our-services/)を参照。同ページからリンクされるSupportの更新一覧は今回404で取得できなかったため、直近変更履歴を網羅できたとは扱わない。実装着手時にOpenAPI・プラン・機器一覧を再取得する。

## 13. 今回の確認結果

認証、主要データAPI、通知、機器・プラン制約、エラー分類、同期上の未保証事項を実装判断に使える形で整理した。公式OpenAPIはYAMLとして解析し、対象operationと参照schemaを照合した。公開HTMLの機器対応マークも確認した。アプリのコード・環境設定・資格情報は変更しておらず、実APIの接続試験はまだ行っていない。
