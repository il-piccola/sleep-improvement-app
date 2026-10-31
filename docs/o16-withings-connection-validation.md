# O-16A・B Withings接続検証の実施状況

更新日: 2026-10-30。状態: **O-16A・Bの初回接続・少量データ確認は完了。** 本人認可、token更新、別プロセスでのtoken再利用、2日→7日の実データ取得を確認。本番移行・継続同期は未実施。

## 本人アカウントでの実測結果

Withings側とローカルのcallbackを `http://localhost:8788/withings/callback` に合わせ、同じPCのブラウザーで本人認可に成功した。scopeは `user.activity,user.info`。refreshで新tokenを永続化した後、機器APIが成功。続いて別CLIプロセスのprobeでも同じ保存済みtokenを読み出して成功した。

最初の2日分は31要求、続く7日分は106要求で、すべて成功した。7日分では8睡眠セッションと7日の日次活動が返った。これは要求・返却件数の検証であり、測定点の一意件数ではない。診断では隣接日・指標別の取得窓が重なる。

| 項目 | 本人アカウントでの結果 |
| --- | --- |
| 基本睡眠・在床時間・覚醒回数 | 値を取得 |
| Light / Deep / REM / Awake詳細 | state 1 / 2 / 3 / 0を取得 |
| 心拍 `hr`・呼吸 `rr` | 時刻mapと数値を取得 |
| HRV `sdnn_1,rmssd,hrv_quality` | 時刻mapと数値を取得。一部0値を含む |
| `sleep_score` | 値を取得 |
| `steps,distance,calories` | 日次値を取得 |
| 機器 | API上はSleep Monitor / Aura Sensor V2 |
| 活動の測定元 | brand=18、is_tracker=false、HealthKit由来のソース |

今回要求した基本・追加指標では、フィールド省略とnullは観測されなかった。0値は欠測と分けて保存している。HRVの0が生理値・品質不良・機器側欠測表現のどれに該当するかは未確定で、平均値に無条件で混ぜる判断はしない。

公開一覧では心拍・呼吸・HRV・スコアにAdvanced Biomarkers印があるが、本人の現在のアカウントでは実値を取得できた。今回、有料契約の追加や変更は行っていない。契約・既存アカウントの例外など適用理由は未確認で、他の利用者も同条件とは断定しない。

### 応答構造と照合

- Sleep詳細とサマリーの `series` は実応答で配列だった。
- サマリーにはid、modified、hash_deviceid、timezoneがあり、今回の全セッションでcompleted=true、timezone=Asia/Tokyoだった。completedの一般的な意味や訂正後のID安定性は未確認。
- 同一日の複数セッションを観測した。日付を単一レコードキーにしてはならない。
- 隣接窓の重複を含む詳細を、セッション範囲でclipしてstate別に区間和集合を取り、時間を合計した。全8セッションでLight・Deep・REM・総睡眠時間がサマリーと秒単位で一致した。
- 完全一致行の除去だけでは集計差が残るケースがあり、区間和集合で解消した。CのNormalizerでは窓の境界による部分重複も処理する。
- 今回more=trueは観測されず、複数ページの追跡は未検証。全履歴取得の完了とは扱わない。
- 活動はHealthKit other step tracker / HealthKit step iPhone trackerで、Withings側の歩数トラッカーではなかった。Withings API経由への切替だけでApple Health依存が完全に消えるわけではない。

### 原本と後続の確認

本人データは `server-data/withings/probe/` の各run配下のraw・manifest.json・report.mdに保存。Git・monitorへ登録するのは本書の技術的な取得可否報告のみ。tokenはruntime-secrets配下で保護する。

C以降には既存Apple Health経路との同期間比較、HRV品質条件、旧新経路の二重計上防止、未知state、手動修正・削除、night_events、ページング、活動詳細、日付境界と長期運転の検証を残す。本人の測定記録は変更していない。

## 実装したコマンド

| コマンド | 内容 |
| --- | --- |
| `npm run withings:setup` | private設定ディレクトリと未入力のconfig.envを作成。既存設定は上書きしない |
| `npm run withings:connect` | loopback callbackを起動し、10分有効の接続待機を開始。表示URLを同じPCのブラウザーで開く |
| `npm run withings:status` | tokenの存在・scope・期限を表示。secretやユーザーIDは表示しない |
| `npm run withings:refresh` | tokenを一度更新し、永続化後に機器APIを呼んで検証 |
| `npm run withings:probe -- --from YYYY-MM-DD --to YYYY-MM-DD` | 1〜7日の日付範囲で機器・睡眠・活動と追加項目の取得を試す |
| `npm run test:withings` | 合成データによるテスト |

現時点ではコマンドを手動実行する。常駐同期、本番Processorへの投入、Webhook、本番UI変更は後続工程。

## 本人による登録・設定

1. [Developer Dashboard](https://developer.withings.com/dashboard/)でアプリを登録するか、利用する既存アプリを選ぶ。
2. Callback URL候補として `http://localhost:8788/withings/callback` を登録する。
3. `runtime-secrets/withings/config.env` の `WITHINGS_CLIENT_ID` と `WITHINGS_CLIENT_SECRET` をローカルで入力する。チャットへsecretを貼り付けない。
4. 設定完了後、接続コマンドで表示するURLをこのWindows PCのブラウザーで開き、本人のWithingsアカウントで許可する。

本人のアプリではlocalhostの登録と認可成功を確認済み。現在の実装はloopback限定で、public URLやiPhoneでの認可には対応しない。iPhoneのlocalhostはこのPCに到達しない。

要求scopeは `user.activity,user.info`。認可コードはcallbackで直ちに交換する。本人の同意操作が完了しても、token保存・実データ取得が成功したことは別途確認する。

## 保存先と保護

- `runtime-secrets/withings/config.env`: client ID/secretとredirect URI。
- `runtime-secrets/withings/tokens.json`: token・更新期限。更新後は原子的に置換。
- `runtime-secrets/withings/operation.lock`: connect/refresh/probeの同時実行を防止。
- `server-data/withings/probe/<run-id>/`: private raw、manifest.json、report.md。

setupとprobeはWindowsでディレクトリの継承ACLを外し、実行ユーザーへアクセスを付与する。POSIXではディレクトリ700、ファイル600を使用する。対象保存先は既存.gitignoreで除外される。個人のrawや診断reportはGit・monitor artifactへ登録しない。

強制終了でlockが残ったときは、実行中のWithingsコマンドがないことを確認してから解除する。refresh中の終了はtokenが先方だけで更新された可能性があるため、token状態を確認し、必要なら再認可する。lockを自動で奪取しない。

## 診断の動作と限界

- 最初は睡眠記録がWithingsアプリに見える1〜2日で実行する。
- 基本サマリー、基本詳細の後、hr・rr・sdnn_1・rmssd・hrv_qualityを個別要求して、失敗を切り分ける。sleep_scoreと日次活動も取得する。
- 選択日には前夜が含まれるため、詳細は各指定日の前日から翌日0時までを基準にする。サマリーの開始終了が広ければ拡張するが、3日を超える異常な範囲では停止する。各リクエストは24時間以下。
- 同じ期間を複数回要求する場合があるが、これは隔離された診断rawであり、本番の睡眠時間へ加算しない。
- null、省略、0、実値を区別する。無権限と断定する独自のエラー解釈はしない。
- moreが返ったらページング未完了として記録する。初回probeは上限付きの少量試験であり、全ページ・全履歴を取得したとは報告しない。
- 不明なseries型はrawを保存してshape-unverifiedとする。型不明を空データとして処理しない。
- API認証エラーはprobeを停止する。HTTP429/5xxや601/522は読み取りだけ上限付き再試行。token交換・更新は自動再試行しない。
- 活動詳細の追加取得、サマリー/詳細の数量比較、訂正時のID安定性、日付境界の網羅検証は本人の基本取得後に進める。

## ローカル検証

合成テスト9件が成功。期間制限、欠測分類、APIエラー秘匿、再試行、token更新保存とアカウント整合、排他、設定検証、HTTP callback経由のstate検証とコード交換、probeのraw/診断出力を確認した。TypeScript/Vite buildとリポジトリ全体のlintも成功。実際のWindows ACLが実行ユーザーのみであること、設定/rawがGit除外されることを確認した。

setup後に本人が資格情報を入力し、callbackの修正・認可・refresh・probeを実施した。最終statusはconnected=true、expired=false。本番のデータ取得元はまだ変更していない。
