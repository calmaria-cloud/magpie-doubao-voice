import { billWindows, note, packWindows, resourceIDs } from './metering.mjs'
import { readPages, reason } from './openapi.mjs'

const consoleBase = 'https://console.volcengine.com'
const pages = new Map([
  ['packs', ['免费额度与资源包', '/speech/new/setting/activate']],
  ['usage', ['用量统计', '/speech/new/usage-statistics']],
  ['bills', ['账单详情', '/finance/bill/detail/']]
])
const projectOK = s => typeof s === 'string' && /^[A-Za-z0-9_.-]{1,128}$/.test(s)
const secretOK = s => typeof s === 'string' && /^[\x21-\x7e]{1,8192}$/.test(s)
const valid = m => m && projectOK(m.project) && secretOK(m.ak) && secretOK(m.sk) &&
  (!m.sessionToken || secretOK(m.sessionToken)) && ['packs', 'bills'].includes(m.scope)

export const keysUrl = consoleBase + '/speech/new/setting/apikeys'
export const meteredLogin = {
  type: 'api',
  label: '语音 API Key + 火山只读用量',
  prompts: [
    { type: 'password', key: 'voiceKey', message: '豆包语音 API Key' },
    { type: 'text', key: 'project', message: '语音 Key 所属项目英文名', placeholder: 'default' },
    { type: 'select', key: 'scope', message: '自动查询范围（项目级，含其他 Key 的用量）', options: [
      { label: '免费额度和预付包', value: 'packs' },
      { label: '另读该项目本月各产品按量账单，只显示语音消费', value: 'bills' }
    ] },
    { type: 'password', key: 'ak', message: '只读 IAM 或 STS Access Key ID' },
    { type: 'password', key: 'sk', message: '只读 Secret Access Key' },
    { type: 'select', key: 'temporary', message: '是否使用 STS 临时凭据', options: [
      { label: '否', value: 'no' }, { label: '是', value: 'yes' }
    ] },
    { type: 'password', key: 'sessionToken', message: 'STS Session Token',
      when: { key: 'temporary', op: 'eq', value: 'yes' } }
  ],
  async authorize(inputs = {}) {
    const text = k => typeof inputs[k] === 'string' ? inputs[k].trim() : ''
    const key = text('voiceKey')
    const metadata = { project: text('project'), scope: text('scope'), ak: text('ak'), sk: text('sk') }
    if (inputs.temporary === 'yes') {
      metadata.sessionToken = text('sessionToken')
      if (!metadata.sessionToken) return { type: 'failed', error: '请填写 STS Session Token' }
    }
    if (!secretOK(key) || !valid(metadata) || key === metadata.ak || key === metadata.sk)
      return { type: 'failed', error: '请核对项目英文名、语音 Key 和独立的只读凭据' }
    return { type: 'success', key, metadata }
  }
}

export async function action(getAuth, _provider, { id }) {
  if (!pages.has(id)) throw new Error('不支持此操作')
  const url = new URL(pages.get(id)[1], consoleBase)
  const project = (await getAuth())?.metadata?.project
  if (id !== 'bills' && projectOK(project)) url.searchParams.set('projectName', project)
  return { url: url.href }
}

export async function usage(getAuth, _provider, { signal } = {}) {
  const actions = Array.from(pages, ([id, [label]]) => ({ id, label }))
  const auth = await getAuth()
  const m = auth?.metadata
  const card = { actions, signIn: 'kept', plan: '豆包语音', windows: [] }
  if (!auth?.key || !valid(m)) {
    card.windows.push(note('用量查询', '可打开控制台查看，自动查询需使用「火山只读用量」登录'))
    return card
  }
  const date = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10)
  const period = date.slice(0, 7)
  card.plan = '豆包语音 · 项目 ' + m.project
  const timeout = AbortSignal.timeout(10000)
  const stop = signal ? AbortSignal.any([signal, timeout]) : timeout
  const packs = readPages('ResourcePacksStatus', {
    ProjectName: m.project, Types: ['prepaid'], ResourceIDs: resourceIDs
  }, m, stop).then(rows => packWindows(rows, date))
    .catch(e => [note('资源包', reason(e))])

  // Billing returns project-wide rows. Filter to voice products in memory,
  // before calculating any totals or sending any data back to Magpie.
  const bills = m.scope === 'bills'
    ? readPages('ListBillDetail', {
      Project: [m.project], BillPeriod: period, GroupTerm: 0, GroupPeriod: 2,
      BillingMode: ['2'], BillCategory: ['consume-use'], IgnoreZero: 0
    }, m, stop).then(rows => billWindows(rows, m.project, period))
      .catch(e => [note(period + ' 按量已出账', reason(e))])
    : [note('按量账单', '未启用自动查询，可打开账单详情')]
  card.windows = (await Promise.all([packs, bills])).flat()
  return card
}
