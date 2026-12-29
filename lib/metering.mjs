import { resources } from './asr.mjs'
import { ASR, ASR_1, ASR_1_CONCURRENT, ASR_2_CONCURRENT } from './common.mjs'

// Console resource IDs differ from the inference request headers.
const services = new Map([
  ['volc.seedtts3.default', '合成 3.0'],
  ['volc.seedtts.default', '合成 2.0'],
  ['volc.seedicl.default', '复刻 2.0'],
  [resources[ASR], '识别 2.0'],
  [resources[ASR_2_CONCURRENT], '识别 2.0 并发'],
  [resources[ASR_1], '识别 1.0'],
  [resources[ASR_1_CONCURRENT], '识别 1.0 并发'],
  ['volc.speech.realtime', '实时音视频'],
  ['volc.speech.dialog', '端到端实时语音'],
  ['volc.seedasr.auc', '录音文件识别 2.0'],
  ['volc.service_type.10074', '音频生成 1.0'],
  ['volc.service_type.10050', '语音播客'],
  ['volc.service_type.10053', '同声传译']
])
export const resourceIDs = [...services.keys()]

export function note(name, display) {
  return { name, display, aside: true }
}

const number = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 6 })
function format(n, unit) {
  if (unit === '小时' || unit === '分钟') {
    const seconds = Math.round(n * (unit === '小时' ? 3600 : 60))
    if (n > 0 && !seconds) return '<1秒'
    const h = Math.floor(seconds / 3600), m = Math.floor(seconds % 3600 / 60)
    return (h ? h + '时' : '') + (m ? m + '分' : '') + (seconds % 60 || !seconds ? seconds % 60 + '秒' : '')
  }
  return number.format(n) + unit
}

export function packWindows(rows, now) {
  const windows = []
  let skipped = 0
  for (const p of rows) {
    const h = p?.Harvest
    const id = p?.ResourceID || h?.ResourceID
    if (p?.State !== 'active' || p.PackType !== 'prepaid' || !services.has(id)) continue
    const expires = typeof p.Expires === 'string' && /^\d{4}-\d\d-\d\d/.test(p.Expires)
      ? p.Expires.match(/^\d{4}-\d\d-\d\d/)[0] : ''
    if (expires && expires < now) continue
    if ((h?.ResourceID && h.ResourceID !== id) || !Number.isFinite(h?.PurchasedAmount) ||
        h.PurchasedAmount <= 0 || !Number.isFinite(h.CurrentUsage) || h.CurrentUsage < 0 ||
        typeof h.Unit !== 'string' || !/^[\p{L}\d()（）/ %_-]{1,20}$/u.test(h.Unit)) {
      skipped++
      continue
    }
    // Trial packs also have PackType=prepaid. TotalHarvests would double count them.
    const free = [p.Code, p.ConfigurationCode].some(s => /^Free_API_Package(?:_|$)/i.test(s))
    const name = (free ? '免费 · ' : '预付包 · ') + services.get(id)
    const multiplier = /^万(?:字数|字符|字)$/.test(h.Unit) ? 10000 : 1
    const unit = /^(?:万)?(?:字数|字符|字)$/.test(h.Unit) ? '字符' : h.Unit
    const convert = n => multiplier === 1 ? n : Math.round(n * multiplier)
    const amount = convert(h.CurrentUsage), limit = convert(h.PurchasedAmount)
    if (!Number.isFinite(amount) || !Number.isFinite(limit) || limit <= 0) { skipped++; continue }
    const left = Math.max(0, limit - amount)
    const display = '已用 ' + format(amount, unit) + ' / ' + format(limit, unit) + '，剩 ' +
      format(left, unit) + (expires ? '，到期 ' + expires : '')
    const level = free ? threshold(amount, limit) : null
    const warning = level == null ? '' : level === 0 ? '已用尽 · ' : '剩余≤' + level + '% · '
    windows.push({ ...note(warning + name, display), amount, limit, unit, used: Math.min(100, 100 * amount / limit) })
  }
  if (skipped) windows.push(note('资源包', skipped + ' 个包缺少有效计量数据，请核对控制台'))
  if (!windows.length) windows.push(note('资源包', '未查到匹配的有效免费包或预付包'))
  return windows
}

export function threshold(amount, limit) {
  if (!(limit > 0) || !Number.isFinite(amount)) return null
  if (amount >= limit) return 0
  if (amount >= 0.90 * limit) return 10
  if (amount >= 0.80 * limit) return 20
  return null
}

const products = new Map([
  ['Doubao-Seed-TTS', '语音合成'],
  ['Doubao_Seed_ASR_Streaming_2.0', '识别 2.0'],
  ['Doubao-Seed-Realtime', '实时音视频'],
  ['Doubao_scene_SLM_Doubao_realtime_voice_model', '端到端实时语音'],
  ['Speech_Recognition_Seed_streaming', '识别 1.0']
])

function voiceProduct(row) {
  if (products.has(row.Product)) return products.get(row.Product)
  // Match only voice products, never all Doubao or Ark charges.
  const label = row.ProductZh
  if (typeof label === 'string' && /^豆包(?:语音合成|声音复刻|流式语音识别|录音文件识别|语音场景大模型|实时音视频通话|端到端实时语音|音频生成|语音播客|同声传译)/.test(label))
    return label.replace(/^豆包(?:语音场景大模型-豆包)?/, '').slice(0, 35)
}

// Bill quantities and money are decimal strings. Don't round each line or use
// binary floating point for sums. An absent value never means zero.
function sum(rows, field) {
  let value = 0n, scale = 0
  for (const row of rows) {
    const s = String(row[field])
    if (!/^-?\d{1,24}(?:\.\d{1,24})?$/.test(s)) return undefined
    const decimals = s.split('.')[1]?.length ?? 0
    const next = Math.max(scale, decimals)
    value = value * 10n ** BigInt(next - scale) + BigInt(s.replace('.', '')) * 10n ** BigInt(next - decimals)
    scale = next
  }
  const digits = (value < 0n ? -value : value).toString().padStart(scale + 1, '0')
  const fraction = scale ? digits.slice(-scale).replace(/0+$/, '') : ''
  return (value < 0n ? '-' : '') + digits.slice(0, digits.length - scale) + (fraction ? '.' + fraction : '')
}

function money(rows, currency) {
  const value = sum(rows, 'PayableAmount')
  if (value === undefined || !/^[A-Z]{3}$/.test(currency)) return '金额未知'
  const [major, minor = ''] = value.split('.')
  return (currency === 'CNY' ? '¥' : currency + ' ') + major + '.' + minor.padEnd(2, '0')
}

export function billWindows(rows, project, period) {
  const groups = new Map(), currencies = new Map(), windows = []
  let incomplete = false
  for (const row of rows) {
    if (!row?.Product && !row?.ProductZh) { incomplete = true; continue }
    const label = voiceProduct(row)
    if (!label) continue
    if (!row.Project || !row.BillPeriod) { incomplete = true; continue }
    if (row.Project !== project || row.BillPeriod !== period) continue
    if (!['2', '按量计费'].includes(String(row.BillingMode)) ||
        !['consume-use', '消费-使用', '消费'].includes(row.BillCategory)) { incomplete = true; continue }
    const currency = row.Currency ?? ''
    const key = JSON.stringify([row.Product, label, row.ChargeItemCode, row.ConfigurationCode,
      row.ElementCode, row.Element, row.Unit, currency])
    if (!groups.has(key)) groups.set(key, { label, rows: [] })
    groups.get(key).rows.push(row)
    if (!currencies.has(currency)) currencies.set(currency, [])
    currencies.get(currency).push(row)
  }
  const title = period + ' 按量已出账'
  if (incomplete) windows.push(note(title, '部分明细缺少归属或计费信息，未合计'))
  else if (!groups.size) windows.push(note(title, '暂无匹配的语音明细，出账可能延迟'))
  else for (const [currency, items] of currencies) {
    windows.push(note(title, '已匹配语音应付 ' + money(items, currency) + '，出账可能延迟'))
  }
  for (const { label, rows: items } of groups.values()) {
    const { Unit, Currency, Element, ConfigName } = items[0]
    const count = sum(items, 'Count'), deducted = sum(items, 'DeductionCount')
    const unit = typeof Unit === 'string' && Unit !== '-' && Unit.trim()
    const usage = unit && count != null ? count + unit : '未知'
    const credit = unit && deducted != null ? deducted + unit : '未知'
    const item = String(Element || ConfigName || '').slice(0, 48)
    windows.push(note([label, item].filter(Boolean).join(' · '),
      '账单用量 ' + usage + '，包抵扣 ' + credit + '，应付 ' + money(items, Currency)))
  }
  return windows
}
