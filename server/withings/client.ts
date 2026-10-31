export type ObjectValue = Record<string, unknown>
export function object(value: unknown): value is ObjectValue {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
export class WithingsError extends Error {
  readonly httpStatus?: number
  readonly apiStatus?: number
  constructor(kind: string, httpStatus?: number, apiStatus?: number) {
    // Never include provider error messages, body, credentials or request URL.
    super(`Withings ${kind}${httpStatus === undefined ? '' : ` HTTP=${httpStatus}`}${apiStatus === undefined ? '' : ` status=${apiStatus}`}`)
    this.httpStatus = httpStatus; this.apiStatus = apiStatus
  }
}
type ClientOptions = { fetch?: typeof fetch; wait?: (ms: number) => Promise<void> }
export class WithingsClient {
  private fetcher: typeof fetch
  private wait: (ms: number) => Promise<void>
  constructor(options: ClientOptions = {}) {
    this.fetcher = options.fetch ?? fetch
    this.wait = options.wait ?? (ms => new Promise(resolve => setTimeout(resolve, ms)))
  }
  async request(path: string, params: Record<string, string>, token?: string): Promise<ObjectValue> {
    if (!['/v2/oauth2', '/v2/user', '/v2/sleep', '/v2/measure'].includes(path)) throw new WithingsError('unsupported endpoint')
    const maxAttempts = path === '/v2/oauth2' ? 1 : 3
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      let response: Response
      try {
        response = await this.fetcher(`https://wbsapi.withings.net${path}`, {
          method: 'POST', redirect: 'error', signal: AbortSignal.timeout(20_000),
          headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
          body: new URLSearchParams(params),
        })
      } catch {
        if (attempt + 1 < maxAttempts) { await this.wait(1000 * 2 ** attempt); continue }
        throw new WithingsError('transport failure (token requests are not retried)')
      }
      let payload: unknown
      try { payload = await response.json() } catch { payload = null }
      const status = object(payload) && typeof payload.status === 'number' ? payload.status : undefined
      const retry = response.status === 429 || response.status >= 500 || status === 601 || status === 522
      if (retry && attempt + 1 < maxAttempts) {
        const raw = response.headers.get('retry-after')
        const seconds = raw === null ? NaN : Number(raw)
        const retryMs = Number.isFinite(seconds) ? seconds * 1000 : raw ? Date.parse(raw) - Date.now() : 0
        // Long server delays are surfaced, never shortened into an early retry.
        if (retryMs > 30_000) throw new WithingsError('retry later', response.status, status)
        await this.wait(Math.max(retryMs || 0, 1000 * 2 ** attempt + Math.random() * 250))
        continue
      }
      if (!response.ok || status !== 0) throw new WithingsError('request failed', response.status, status)
      if (!object(payload) || !object(payload.body)) throw new WithingsError('invalid response body', response.status, status)
      return payload.body
    }
    throw new WithingsError('retry exhausted')
  }
}
