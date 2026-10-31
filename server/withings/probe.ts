import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { writeFile } from 'node:fs/promises'
import { object, WithingsClient, WithingsError } from './client.ts'
import { atomicJson, privateDirectory } from './storage.ts'
import type { WithingsConfig } from './config.ts'
import type { Tokens } from './oauth.ts'

export function dateRange(from: string, to: string): string[] {
  const valid = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s) && Number.isFinite(Date.parse(s)) && new Date(s).toISOString().slice(0, 10) === s
  if (!valid(from) || !valid(to)) throw new Error('Dates must be real YYYY-MM-DD dates')
  const days = (Date.parse(to) - Date.parse(from)) / 86_400_000 + 1
  if (!Number.isInteger(days) || days < 1 || days > 7) throw new Error('Probe range must be 1 to 7 inclusive calendar days')
  return Array.from({ length: days }, (_, i) => new Date(Date.parse(from) + i * 86_400_000).toISOString().slice(0, 10))
}

export function fieldStats(rows: Record<string, unknown>[], fields: string[]) {
  return Object.fromEntries(fields.map(field => {
    let missing = 0, nulls = 0, zero = 0, values = 0, invalid = 0
    const types = new Set<string>()
    function visit(v: unknown) {
      if (v === null) { nulls++; return }
      if (object(v)) { types.add('map'); Object.values(v).forEach(visit); return }
      types.add(typeof v)
      if (typeof v === 'number' && Number.isFinite(v)) { values++; if (v === 0) zero++ }
      else invalid++
    }
    for (const row of rows) {
      const data = object(row.data) ? row.data : row
      if (!(field in data)) missing++; else visit(data[field])
    }
    return [field, { records: rows.length, missing, nulls, zero, values, invalid, types: [...types] }]
  }))
}

export function extractRows(body: Record<string, unknown>, kind: 'devices' | 'summary' | 'detail' | 'activity' | 'intraday'): Record<string, unknown>[] {
  const collection = body[kind === 'devices' ? 'devices' : kind === 'activity' ? 'activities' : 'series']
  if (Array.isArray(collection) && collection.every(object)) return collection
  if (kind === 'intraday' && object(collection) && Object.values(collection).every(object)) return Object.values(collection) as Record<string, unknown>[]
  // Accept documented single-segment shape, but never turn an unknown shape into "no data".
  if (kind === 'detail' && object(collection) && typeof collection.startdate === 'number' && typeof collection.enddate === 'number') return [collection]
  throw new Error('Unrecognized collection shape; inspect private raw')
}

type Job = { name: string; path: string; params: Record<string, string>; kind: 'devices' | 'summary' | 'detail' | 'activity' | 'intraday'; fields: string[] }
export async function probe(config: WithingsConfig, client: WithingsClient, tokens: Tokens, from: string, to: string,
  progress: (text: string) => void = () => {}, pause = (ms: number) => new Promise<void>(r => setTimeout(r, ms))) {
  const days = dateRange(from, to)
  await privateDirectory(config.rawDir)
  const directory = join(config.rawDir, `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}`)
  await privateDirectory(directory)
  const observations: Record<string, unknown>[] = []
  let serial = 0
  let authFailed = false
  const run = async (job: Job): Promise<Record<string, unknown>[]> => {
    const index = ++serial
    const observation: Record<string, unknown> = { name: job.name, path: job.path, params: job.params, attemptedAt: new Date().toISOString() }
    observations.push(observation)
    let rows: Record<string, unknown>[] = []
    let persistenceFailed = false
    try {
      const body = await client.request(job.path, job.params, tokens.accessToken)
      const filename = `${String(index).padStart(3, '0')}.json`
      await atomicJson(join(directory, filename), body)
      observation.rawFile = filename
      observation.sha256 = createHash('sha256').update(JSON.stringify(body)).digest('hex')
      observation.hashEncoding = 'JSON.stringify(body), UTF-8'
      observation.httpSuccess = true; observation.apiStatus = 0
      const more = body.more === true || body.more === 1
      observation.pagination = more ? 'incomplete-more-returned' : 'not-observed'
      // Small bounded probe does not claim to have exhausted pagination.
      observation.offsetPresent = 'offset' in body
      rows = extractRows(body, job.kind)
      observation.result = rows.length ? 'records-returned' : 'no-records'
      observation.count = rows.length
      observation.fields = fieldStats(rows, job.fields)
      observation.recordKeys = [...new Set(rows.flatMap(row => Object.keys(row)))].sort()
      if (job.kind === 'detail') observation.states = [...new Set(rows.map(row => row.state))]
    } catch (error) {
      if (error instanceof WithingsError) {
        observation.result = 'request-failed'; observation.httpStatus = error.httpStatus; observation.apiStatus = error.apiStatus
        authFailed = error.httpStatus === 401 || [100, 101, 102, 200, 401].includes(error.apiStatus ?? -1)
      } else {
        observation.result = observation.rawFile ? 'shape-unverified' : 'local-persistence-failed'
        persistenceFailed = !observation.rawFile
      }
    }
    await atomicJson(join(directory, 'manifest.json'), { version: 1, from, to, timezone: 'Asia/Tokyo', complete: false, observations })
    progress(`${job.name}: ${observation.result}`)
    if (authFailed) throw new Error('Probe stopped after authentication failure; private manifest retained')
    if (persistenceFailed) throw new Error('Probe stopped after private raw persistence failure')
    await pause(600)
    return rows
  }
  await run({ name: 'devices', path: '/v2/user', params: { action: 'getdevice' }, kind: 'devices', fields: [] })
  const basic = ['total_sleep_time', 'total_timeinbed', 'lightsleepduration', 'deepsleepduration', 'remsleepduration', 'wakeupduration', 'wakeupcount']
  for (const day of days) {
    const summaries = await run({ name: `summary-${day}`, path: '/v2/sleep', kind: 'summary', fields: basic,
      params: { action: 'getsummary', startdateymd: day, enddateymd: day, data_fields: basic.join(',') } })
    // Include the preceding day for a sleep ending on the selected date. Union with returned sessions.
    const midnight = Date.parse(`${day}T00:00:00+09:00`) / 1000
    let start = midnight - 86400, end = midnight + 86400
    for (const row of summaries) {
      if (typeof row.startdate === 'number' && typeof row.enddate === 'number' && row.enddate > row.startdate) {
        start = Math.min(start, row.startdate); end = Math.max(end, row.enddate)
      }
    }
    // Do not trust pathological response dates to trigger unbounded collection.
    if (end - start > 3 * 86400) throw new Error('Unexpected sleep span; probe stopped for review')
    for (let window = start; window < end; window += 86400) {
      const params = { action: 'get', startdate: String(window), enddate: String(Math.min(window + 86400, end)) }
      await run({ name: `detail-${day}-${window}`, path: '/v2/sleep', kind: 'detail', fields: [], params })
      for (const fields of [['hr'], ['rr'], ['sdnn_1'], ['rmssd'], ['hrv_quality']]) {
        await run({ name: `${fields[0]}-${day}-${window}`, path: '/v2/sleep', kind: 'detail', fields,
          params: { ...params, data_fields: fields.join(',') } })
      }
    }
    await run({ name: `score-${day}`, path: '/v2/sleep', kind: 'summary', fields: ['sleep_score'],
      params: { action: 'getsummary', startdateymd: day, enddateymd: day, data_fields: 'sleep_score' } })
    const activity = ['steps', 'distance', 'calories']
    await run({ name: `activity-${day}`, path: '/v2/measure', kind: 'activity', fields: activity,
      params: { action: 'getactivity', startdateymd: day, enddateymd: day, data_fields: activity.join(',') } })
  }
  await atomicJson(join(directory, 'manifest.json'), { version: 1, from, to, timezone: 'Asia/Tokyo', complete: true,
    meaning: 'Probe attempts finished; not a full-history or pagination-completeness claim', observations })
  const report = [
    '# Withings接続診断', '',
    'このレポートは要求の成否と項目の存在を示します。全履歴取得や本番移行の完了判定ではありません。',
    'null・省略だけでは権限不足と断定しません。個人の測定値・機器ID・tokenは掲載しません。', '',
    '| 要求 | 結果 | 件数 | ページング |', '| --- | --- | ---: | --- |',
    ...observations.map(o => `| ${o.name} | ${o.result} | ${o.count ?? '-'} | ${o.pagination ?? '-'} |`), '',
    '| 要求 / 項目 | 値数 | うち0 | null | 省略行 | 不明な値型 |', '| --- | ---: | ---: | ---: | ---: | ---: |',
    ...observations.flatMap(o => object(o.fields) ? Object.entries(o.fields).map(([name, value]) => {
      const s = value as ReturnType<typeof fieldStats>[string]
      return `| ${o.name} / ${name} | ${s.values} | ${s.zero} | ${s.nulls} | ${s.missing} | ${s.invalid} |`
    }) : []), '',
    '日付・件数は個人の生活情報になり得るため、このファイルもprivate領域に保存します。',
  ].join('\n')
  await writeFile(join(directory, 'report.md'), report, { mode: 0o600, flag: 'wx' })
  return { directory, requests: observations.length, failures: observations.filter(o => !['records-returned', 'no-records'].includes(String(o.result))).length }
}
