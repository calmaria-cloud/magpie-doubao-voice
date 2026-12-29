import { createHash, createHmac } from 'node:crypto'
import { setTimeout as pause } from 'node:timers/promises'

// Keep the management credentials separate from the speech gateway.
// Only these read operations on the official OpenAPI host may be signed.
const host = 'open.volcengineapi.com'
const operations = new Map([
  ['ServiceStatus', ['speech_saas_prod', '2025-05-20', 'cn-beijing']],
  ['ListSpeakers', ['speech_saas_prod', '2025-05-20', 'cn-beijing']],
  ['BatchListMegaTTSTrainStatus', ['speech_saas_prod', '2025-05-21', 'cn-beijing']],
  ['ResourcePacksStatus', ['speech_saas_prod', '2025-05-20', 'cn-beijing']],
  ['ListBillDetail', ['billing', '2022-01-01', 'cn-north-1']]
])
const sha = s => createHash('sha256').update(s).digest('hex')
const hmac = (k, s) => createHmac('sha256', k).update(s).digest()

export function signedRequest(action, params, { ak, sk, sessionToken }, now = new Date()) {
  const [service, version, region] = operations.get(action)
  const date = now.toISOString().replace(/[-:]|\.\d{3}/g, '')
  const day = date.slice(0, 8)
  const query = new URLSearchParams({ Action: action, Version: version }).toString()
  const body = JSON.stringify(params)
  const hash = sha(body)
  const headers = { host, 'x-content-sha256': hash, 'x-date': date }
  if (sessionToken) headers['x-security-token'] = sessionToken
  const names = Object.keys(headers).join(';')
  const lines = Object.entries(headers).map(([k, v]) => k + ':' + v + '\n').join('')
  const canonical = ['POST', '/', query, lines, names, hash].join('\n')
  const scope = [day, region, service, 'request']
  const message = ['HMAC-SHA256', date, scope.join('/'), sha(canonical)].join('\n')
  const key = scope.reduce(hmac, sk)
  const signature = hmac(key, message).toString('hex')
  headers.authorization = 'HMAC-SHA256 Credential=' + ak + '/' + scope.join('/') +
    ', SignedHeaders=' + names + ', Signature=' + signature
  headers['content-type'] = 'application/json; charset=UTF-8'
  return { url: 'https://' + host + '/?' + query, init: { method: 'POST', redirect: 'error', headers, body } }
}

class ReadError extends Error {}
export function reason(e) {
  if (e instanceof ReadError) return e.message
  return e?.name === 'TimeoutError' || e?.name === 'AbortError' ? '查询超时或取消' : '查询失败，请检查网络与只读权限'
}

export async function query(action, params, credentials, signal) {
  const { url, init } = signedRequest(action, params, credentials)
  const res = await fetch(url, { ...init, signal })
  if (res.status === 401 || res.status === 403) throw new ReadError('请检查只读凭据与授权')
  if (res.status === 429) throw new ReadError('查询频率受限，请稍后重试')
  if (!res.ok) throw new ReadError('查询失败 HTTP ' + res.status)
  const data = await res.json()
  if (data?.ResponseMetadata?.Error || !data?.Result) throw new ReadError('请检查项目、只读凭据与授权')
  if (data.Result.Warning) throw new ReadError('筛选条件未完全生效，已隐藏结果')
  return data.Result
}

// Never report partial pages as totals. Limit page count and obey Billing's 5 QPS.
export async function readPages(action, params, credentials, signal) {
  const billing = action === 'ListBillDetail'
  const rows = []
  let total
  for (let page = 1; page <= 20; page++) {
    const paging = billing ? { Offset: rows.length, Limit: 300, NeedRecordNum: 1 } : { PageNumber: page, PageSize: 10 }
    if (page > 1 && billing) await pause(210, undefined, { signal })
    const result = await query(action, { ...params, ...paging }, credentials, signal)
    const count = billing ? result.Total : result.TotalCount
    const offset = billing ? result.Offset : result.PageNumber
    const items = billing ? result.List : result.Packs
    total ??= count
    if (!Number.isSafeInteger(count) || count < 0 || count !== total ||
        ((page > 1 || offset != null) && offset !== (billing ? rows.length : page))) break
    if (total === 0 && items == null) return []
    if (!Array.isArray(items)) break
    rows.push(...items)
    if (rows.length === total) return rows
    if (rows.length > total || !items.length) break
  }
  throw new ReadError('分页不完整，未汇总，请查看控制台')
}
