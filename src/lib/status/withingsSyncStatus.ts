export type WithingsSyncStatus = {
  provider?: string
  lastStatus?: string
  syncState?: string
  requiresReauthorization?: boolean
  processedDataStaleReason?: string | null
}

export function describeWithingsSync(status: WithingsSyncStatus): { label: string; detail: string; tone: 'ok' | 'caution' } {
  if (status.requiresReauthorization) return {
    label: 'Withings 再接続が必要', detail: '本人認可を更新してください。取得済みのデータは保持しています。', tone: 'caution',
  }
  if (status.lastStatus !== 'normal') return {
    label: 'Withings同期 要確認',
    detail: status.processedDataStaleReason === 'withings_processing_stale'
      ? '取得後の処理が完了していません。直前の完成データを表示しています。'
      : status.syncState === 'retry-needed'
        ? '同期に失敗しました。直前の完成データを表示し、次回の同期で再試行します。'
        : '同期の更新が止まっています。このPCの稼働・ネット接続を確認してください。',
    tone: 'caution',
  }
  return {
    label: status.syncState === 'running' || status.syncState === 'backfilling' ? 'Withings 同期中' : 'Withings同期 正常',
    detail: '10分間隔で同期します。PCの稼働・ログオン中に取得します。', tone: 'ok',
  }
}
