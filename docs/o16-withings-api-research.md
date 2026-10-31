# O-16 Withings API調査と移行方針

調査日: 2026-10-30（日本時間）。事前調査の記録。後続の接続ツール実装と本人データ検証は[接続検証状況](./o16-withings-connection-validation.md)を参照。

詳細な引数・応答・エラー・同期条件は [O-16 API詳細仕様](./o16-withings-api-specification.md)を参照。追加調査で公式機器一覧の対応マークを確認したところ、睡眠マットの心拍・呼吸関連・HRV・睡眠スコア等にはAdvanced Biomarkersの印がある。APIにフィールドが定義されていることと、無料プランで本人のデータを取得できることは区別する。

実接続での補足: 本人の既存アカウントでは心拍・呼吸・HRV・睡眠スコアにも実値が返った。公開一覧の印だけでこのアカウントの取得を不可と判断しない。契約名や適用例外の理由は未確認であり、他アカウントの無料取得を保証する結果ではない。

Withings由来の睡眠はAPI直取得へ移行できる見込みが高い。一方、現行のApple Health経路は複数機器のデータを集約しているため、全項目を同じ内容で置き換えられるとは限らない。O-16は睡眠詳細の並行取得と比較から開始し、機器別の欠測と意味の違いを確かめて切り替える。

## 1. 利用条件

個人が自分のデータを取得する用途もPublic APIの対象。Withingsアプリで機器を設定し、Withingsアカウントへの同期後にAPIから読む。認可後は過去のデータも取得対象になる。[Public API概要](https://developer.withings.com/developer-guide/v3/integration-guide/public-health-data-api/public-health-data-api-overview/)、[OAuthフロー](https://developer.withings.com/developer-guide/v3/integration-guide/public-health-data-api/get-access/oauth-web-flow/)

- Start for Freeは初期10ユーザー。超過は審査で上限拡張できる。
- **2026-10-12より後に作成されたWithingsアカウントは、無料APIプランとのデータ共有にWithings+が必要。**それ以前のアカウントは対象外。基準は今回作るAPIアプリの日付ではなく、利用者のWithingsアカウントの作成日。
- Enterprise/Advanced Biomarkersは個別契約。AHIなどの高度な項目は基本プランで取得できると仮定しない。

出典: [現行料金・条件](https://static.withings.com/content/api/plans/plans.html)。変更境界日のアカウントや実際の権限は管理画面で確認する。

標準APIの制限はアプリ全体で120リクエスト/分。デバイスがクラウドへ同期するまでデータは取得できず、API化だけで測定直後の反映を保証するものではない。[通知仕様](https://developer.withings.com/developer-guide/v3/integration-guide/public-health-data-api/data-api/notifications/notification-overview/)

## 2. 現行データとの対応

現行コードの対象は睡眠と6つのHealth指標。確認箇所は `processor/types.ts`、`processor/healthMetricTypes.ts`、`processor/dailyHealthMetrics.ts`、`processor/sleepWindowHealthMetrics.ts`、`src/lib/importers/healthAutoExportJsonNormalizer.ts`。これは実装上の対応項目であり、本人の原本すべてに値が存在することを意味しない。

| 現行項目 | Withingsでの取得候補 | 移行上の判断 |
| --- | --- | --- |
| 睡眠開始・終了、ステージ | Sleep `get` の `startdate/enddate/state` | 主な移行対象。合計値だけでなく時系列を使う |
| 歩数 `step_count` | Getactivity `steps` | Withings側に活動記録がある場合。睡眠マットだけで歩数は補えない |
| 歩行・走行距離 | Getactivity `distance`（m） | 現行の距離対象と同じか、機器・活動種別・単位を確認 |
| 活動エネルギー | Getactivity `calories`（kcal） | `totalcalories`は安静時消費込みなので代用しない |
| 睡眠中の心拍数 | Sleep `get` の `hr`、Getsummaryの心拍統計 | 既存の睡眠ブロック別集計には時系列を使う |
| 睡眠中の呼吸数 | Sleep `get` の `rr`、Getsummaryの呼吸統計 | 機器・地域・プランによる利用可否を実レスポンスで確認 |
| HRV | Sleep `get` の `sdnn_1/rmssd/hrv_quality` | 既存の単一HRV欄に無条件で混在させない |

項目・単位の出典: [公式OpenAPI](https://developer.withings.com/openapi.yaml)、[機器別データ一覧](https://developer.withings.com/developer-guide/v3/data-api/all-available-health-data/)。機器一覧の対応マークは初回のテキスト抽出では欠落したが、追加調査でHTMLのマークと凡例を確認した。機種・プランの対応は詳細仕様の表を参照。本人のアカウント権限は未確認。

Apple WatchやiPhoneなどがApple Healthへ記録した値を、Withings APIがすべて再公開するとは保証できない。一方、仕様には外部ソース睡眠の `asleepduration` も存在するため「Withings機器以外の記録は絶対に返らない」とも断定しない。本人のデータで測定元と取得内容を比較する。

## 3. 使用するAPI

ベースURLは `https://wbsapi.withings.net`。以下はPOSTで、データ取得時は `Authorization: Bearer ...` を付ける。公式例ではフォーム形式を使用する。

| API | 用途 | 主な引数・結果 |
| --- | --- | --- |
| `/v2/sleep`、`action=get` | 睡眠詳細 | Unix秒の `startdate/enddate`、`data_fields`。ステージと心拍等の時刻別値 |
| `/v2/sleep`、`action=getsummary` | 睡眠セッションの要約・更新検出 | `startdateymd/enddateymd` または `lastupdate`。両方式を併用しない |
| `/v2/measure`、`action=getactivity` | 日別活動 | `steps,distance,calories` 等。日付範囲または `lastupdate` |
| `/v2/measure`、`action=getintradayactivity` | 活動・心拍等の詳細 | 必要な場合に追加。日別集計と二重加算しない |
| `/v2/user`、`action=getdevice` | 機器確認 | 記録の機器識別情報との対応 |
| `/notify` | 通知購読 | Sleepは `appli=44`、Activityは `appli=16` |

出典: [APIリファレンス](https://developer.withings.com/api-reference/)、[公式OpenAPI](https://developer.withings.com/openapi.yaml)、[通知カテゴリ](https://developer.withings.com/developer-guide/v3/integration-guide/public-health-data-api/data-api/notifications/notification-content/)

### 睡眠詳細とサマリーを分ける

`get` の冒頭仕様は、24時間を超える期間を指定しても開始から24時間しか返さないと明記している。初回履歴取得も24時間以下に分割する。レスポンス内の一部説明には7日という記載もあるため、長い範囲を一括取得できると仮定しない。

`getsummary` にはセッションの `id`、開始・終了、`date`、`timezone`、`modified`、`hash_deviceid`、`completed` がある。日付を一意キーにせず、同じ日の複数セッションを保存する。`completed=false` は暫定データとして再取得対象にする。ページングの `more/offset` が返る場合は続きまで取得し、パラメーターの挙動を接続試験で検証する。

追加候補には睡眠スコア、入眠潜時、睡眠効率、総在床時間、覚醒時間、いびきがある。ただし集計値からステージ区間や時刻を逆算しない。既存の分割睡眠分析には詳細APIが必要。

### ステージ変換案

| Withings state | 現行モデルへの変換案 |
| --- | --- |
| 0 awake | `awake` |
| 1 light | `asleep_core` に表示上対応。ただし原値lightを保存し、AppleのCoreと測定上同一とは扱わない |
| 2 deep | `asleep_deep` |
| 3 rem | `asleep_rem` |
| 4 manual | 手動入力であることを保存し、詳細不明の睡眠として扱う |
| 5 unspecified | `asleep_unspecified` |
| 15 out of bed | 睡眠時間に含めない。特定プランが必要 |

HRVの `sdnn_1` は1分窓、`rmssd` は別方式。現行 `heart_rate_variability/ms_raw` だけでは方式や窓を表現できないため、metric subtype・測定窓・quality・providerを保持する拡張が必要。既存原本のHRV定義も確認し、同じ単位だけを理由に連続した推移にしない。

## 4. 認証とトークン管理

1. Developer Dashboardでアプリを登録し、client ID/secretとredirect URIを設定。
2. ブラウザーを `https://account.withings.com/oauth2_user/authorize2` へ移動して本人が認可。
3. callbackで `state` を検証し、認可コードを30秒以内に `/v2/oauth2` の `action=requesttoken` へ交換。
4. `userid`、アクセストークン、有効期限、リフレッシュトークンをサーバー側で保存。
5. 取得・更新をバックエンドで継続する。

睡眠・活動のscopeは `user.activity`。機器一覧を取得するなら `user.info`、体重などの計測値は `user.metrics`。入床・離床イベント通知の `user.sleepevents` は睡眠詳細取得そのものには不要。[認可URLとscope](https://developer.withings.com/developer-guide/v3/integration-guide/public-health-data-api/get-access/oauth-authorization-url/)

アクセストークンは3時間、リフレッシュトークンは1年。更新のたびに新しいrefresh tokenを保存する。旧トークンは新規発行から8時間、または新access token使用で失効するため、更新の同時実行をロックし、新旧トークンの切替を原子的に行う。[トークン仕様](https://developer.withings.com/developer-guide/v3/integration-guide/public-health-data-api/get-access/access-and-refresh-tokens-no-recover/)

公式ガイドにはnonceとHMAC-SHA256署名方式があり、OpenAPIはclient secret方式も明記する。署名を全APIで必須と誤解せず、採用方式を接続試験で固定する。[署名ガイド](https://developer.withings.com/developer-guide/v3/integration-guide/public-health-data-api/get-access/sign-your-requests/)、[トークンAPI](https://developer.withings.com/api-reference/#operation/oauth2-getaccesstoken)

実装案ではsecret/tokenをブラウザー・Vite環境変数・Git・ログに出さず、ローカル常駐サービスの保護領域に保存する。APIエラーはHTTPだけでなくJSONの `status` も確認する。失効時は最後の正常データを保持し、再連携が必要な状態を表示する。

## 5. O-16の構成案

```text
Withings機器 → Withingsクラウド
  → ローカル常駐サービスのOAuth・定期取得
  → Withings raw JSON保存 → 専用Normalizer
  → 既存Processor → Processed Data → 既存API/Web
```

まず本人用の定期取得で検証し、必要ならWebhookを追加する。通常時5〜15分間隔は初期案であり、反映時間の実測で調整する。公式推奨はWebhookによる変更通知後のAPI取得。[推奨アーキテクチャ](https://developer.withings.com/developer-guide/v3/integration-guide/public-health-data-api/data-api/recommended-architecture/)

現行Cloudflare経路にはAccess保護がある。Webhookを追加する場合、WithingsのPOSTがログイン画面へ転送されない専用受信経路が必要。アプリ全体の認証を解除せず、通知専用のsecret確認・送信元制限を検討する。通知は取り逃しがあり得るため、定期差分取得も残す。

初回は対象期間を分割して取得し、通常はサマリーの `lastupdate` から更新セッションを検出して詳細を再取得する。カーソルは全ページの保存成功後に進め、少し重なる期間を再取得して冪等に反映する。訂正で消えた旧ステージは有効データから置換し、raw履歴は別に残す。削除通知・削除反映の網羅性は未確認なので、定期的な期間照合も必要。

Withingsの `date` をそのままアプリの睡眠日にはしない。Unix秒・返却timezoneを保持し、現行のAsia/Tokyo、既定18時境界で再計算する。月をまたぐ睡眠、昼寝、30分以内の結合、重複判定は既存Processorの意味を維持する。

ソース形式は `withings_api` などで明示し、provider/user/deviceと取得経路を区別する。同じWithings測定がApple Health経由とAPI直取得の両方にあると、取得時刻や丸め方の差で既存重複判定から漏れる可能性がある。並行試験は別snapshotで比較し、本番では採用する経路を明示して二重加算を防ぐ。

現行O-15bにはファイル別正規化キャッシュ、完成snapshotと期間APIがあるため、まず取得層とNormalizerを追加して再利用する。ただし最終raw更新だけではAPI同期停止を検知できない。最終試行・最終成功・データ時刻・再認可の要否を別に監視する。[O-15b検証](./o15b-incremental-processing-validation.md)

## 6. 実装前の確認と完了条件

本人の機種・販売地域・Withingsアカウント作成時期を確認する。次に本人の認可で少量取得し、Sleep詳細、呼吸、HRV、活動の実際の有無と履歴の範囲を調べる。認証フローは公式の `mode=demo` でも試せるが、本人の機器の項目可否は実データで判断する。

切替の完了条件案:

- 同じ7〜14日程度で、既存経路と開始終了・ステージ・合計・欠測を比較できる。
- 分割睡眠、短い昼寝、日付境界、月跨ぎ、手動修正、遅延同期を扱える。
- 24時間分割・ページングで欠落せず、同期間の再取得で件数や合計が増えない。
- トークン更新、通信断、レート制限、プロセス再起動から復旧できる。
- API直取得とApple Health経由の同一測定を二重計上しない。
- 欠測を0として保存しない。比較不能なHRVやLight/Coreを同一測定として扱わない。
- 原本と既存snapshotを保全し、問題時に既存経路へ戻せる。

今回の確認範囲は公開仕様とリポジトリのコード・設計資料。本人のWithings認可、実API呼出し、機種別の取得可否、データ一致は未検証。アプリ実装・稼働設定は変更していない。

## 7. 公式資料の不整合

- 公式 `llms.md` の通知カテゴリ例が詳細の通知カテゴリページと一致しない。実装では詳細ページと実レスポンスを優先する。
- Sleep `get` は冒頭に24時間制約、一部レスポンス説明に7日という記載がある。24時間以下で取得し、境界の欠落を検証する。
- OpenAPIにはURL末尾空白、条件付き必須をすべてrequiredとする記載、`series` の型など、自動生成時に検証が必要な箇所がある。仕様ファイルを無修正でクライアント生成に使わない。

APIリファレンスのブラウザー用本文が動的表示のため、公式サイトが案内する [OpenAPI](https://developer.withings.com/openapi.yaml) を直接取得してパラメーターとレスポンスを確認した。今後の実装開始時にも最新仕様を再確認する。
