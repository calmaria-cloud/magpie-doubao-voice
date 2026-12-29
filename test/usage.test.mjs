import test from 'node:test'
import assert from 'node:assert/strict'
import { DoubaoVoice } from '../opencode.mjs'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { signedRequest, readPages } from '../lib/openapi.mjs'
import { packWindows, billWindows } from '../lib/metering.mjs'

const { auth } = await DoubaoVoice()
const originalHome = process.env.DOUBAO_VOICE_HOME
test.before(() => { process.env.DOUBAO_VOICE_HOME = join(tmpdir(), randomUUID()) })
test.after(() => {
  if (originalHome === undefined) delete process.env.DOUBAO_VOICE_HOME
  else process.env.DOUBAO_VOICE_HOME = originalHome
})
const inputs = {
  voiceKey: 'example-voice', project: 'demo', scope: 'packs', ak: 'example-ak', sk: 'example-sk', temporary: 'no'
}
const login = overrides => auth.methods[1].authorize({ ...inputs, ...overrides })
const account = async overrides => {
  const { key, metadata } = await login(overrides)
  return async () => ({ type: 'api', key, metadata })
}
const pack = {
  State: 'active', PackType: 'prepaid', Code: 'Free_API_Package_demo',
  ResourceID: 'volc.seedtts3.default', Expires: '2030-01-01',
  Harvest: { Unit: '万字数', PurchasedAmount: 1, CurrentUsage: 0.1111 }
}
const row = {
  Project: 'demo', BillPeriod: '2026-01', Product: 'Doubao-Seed-TTS',
  BillingMode: '按量计费', BillCategory: '消费-使用', Element: '合成计量',
  Unit: '字符', Count: '20', DeductionCount: '10', PayableAmount: '0.21', Currency: 'CNY'
}
const bill = rows => billWindows(rows, 'demo', '2026-01')
const result = data => Response.json({ Result: data })
async function mockFetch(handler, run) {
  const old = globalThis.fetch
  const calls = []
  try {
    globalThis.fetch = async (url, init) => {
      const request = { url: new URL(url), init, body: JSON.parse(init.body) }
      calls.push(request)
      return handler(request)
    }
    return await run(calls)
  } finally { globalThis.fetch = old }
}

test('read signatures match the official SDK fixtures with and without STS', () => {
  // Artificial inputs compared with @volcengine/openapi 1.36.2.
  for (const [action, sessionToken, expected] of [
    ['ResourcePacksStatus', undefined, 'ac0a5e7467ef1af5039c8c1c576de9ca5d8cabc3ed2e37aa9da8488b952468da'],
    ['ListBillDetail', 'temporary', '5e8c57168fe6dce5abbd105d7fc432c0d68295e03fce000a544208985215699a']
  ]) {
    const { url, init } = signedRequest(action, { ProjectName: 'default' },
      { ak: 'example', sk: 'test-only', sessionToken }, new Date('2026-03-12T01:23:45Z'))
    assert.equal(new URL(url).origin, 'https://open.volcengineapi.com')
    assert.equal(init.redirect, 'error')
    assert.equal(init.headers.authorization.split('Signature=')[1], expected)
    assert.equal(init.headers['x-security-token'], sessionToken)
  }
  assert.throws(() => signedRequest('OtherAction', {}, inputs))
})

test('basic login makes no management requests and offers only fixed console actions', async () => {
  const basic = async () => ({ type: 'api', key: inputs.voiceKey })
  await mockFetch(() => { throw Error('unexpected') }, async calls => {
    const card = await auth.usage(basic)
    assert.equal(calls.length, 0)
    assert.equal(card.actions.length, 4)
    assert.match(card.windows[0].display, /控制台/)
    for (const { id } of card.actions) {
      const { url } = await auth.action(basic, {}, { id })
      assert.equal(new URL(url).origin, 'https://console.volcengine.com')
      assert.ok(!url.includes(inputs.voiceKey))
    }
    await assert.rejects(auth.action(basic, {}, { id: 'https://example.org' }))
  })
})

test('metered sign-in validates credentials and keeps management secrets out of loader options', async () => {
  for (const bad of [{ project: '../test' }, { scope: 'all' }, { sk: '' }, { ak: inputs.voiceKey },
    { temporary: 'yes' }, { sk: 'bad\nheader' }]) assert.equal((await login(bad)).type, 'failed')
  const get = await account({ temporary: 'yes', sessionToken: 'test-sts' })
  const loaded = await auth.loader(get)
  assert.equal(loaded.apiKey, inputs.voiceKey)
  assert.doesNotMatch(JSON.stringify(loaded), /example-ak|example-sk|test-sts/)
  assert.equal(new URL((await auth.action(get, {}, { id: 'packs' })).url).searchParams.get('projectName'), 'demo')
})

test('only valid active packs are counted, preserving contract units, dates and scopes', () => {
  const w = packWindows([pack, { ...pack, State: 'disabled' }, { ...pack, Expires: '2024-12-31' },
    { ...pack, PackType: 'quota' }, { ...pack, ResourceID: 'unknown' },
    { ...pack, Code: 'other', ResourceID: 'volc.seedasr.sauc.duration',
      Harvest: { Unit: '小时', CurrentUsage: 1.25, PurchasedAmount: 3 } },
    { ...pack, Code: '', ConfigurationCode: 'Free_API_Package', ResourceID: 'volc.speech.realtime',
      Harvest: { Unit: '分钟', CurrentUsage: 0.5, PurchasedAmount: 1 } }
  ], '2026-01-01')
  assert.equal(w.length, 3)
  assert.match(w[0].name, /免费/)
  assert.match(w[0].display, /剩 8,889字符，到期 2030-01-01/)
  assert.equal(w[0].amount, 1111)
  assert.equal(w[0].limit, 10000)
  assert.match(w[1].name, /预付包/)
  assert.match(w[1].display, /剩 1时45分/)
  assert.match(w[2].display, /剩 30秒/)
  assert.ok(w.every(v => v.aside && !v.free))
})

test('missing or mismatched pack readings are never rendered as full allowances', () => {
  const w = packWindows([null, undefined, { ...pack.Harvest, CurrentUsage: null },
    { ...pack.Harvest, ResourceID: 'other' }].map(Harvest => ({ ...pack, Harvest })), '2026-01-01')
  assert.equal(w.length, 1)
  assert.match(w[0].display, /4 个包缺少/)
  assert.equal(w[0].used, undefined)
  assert.match(packWindows([], '2026-01-01')[0].display, /未查到/)
})

test('bill filters by project, period and voice product, preserving decimal amounts, units and currency', () => {
  const w = bill([row, { ...row, PayableAmount: '0.090001', Count: '1.01', BillingMode: 2, BillCategory: 'consume-use' },
    { ...row, Unit: '秒', PayableAmount: '0' }, { ...row, Currency: 'USD' },
    { ...row, Project: 'other' }, { ...row, BillPeriod: '2025-12' },
    { ...row, Product: 'ark', ProductZh: '豆包文本', PayableAmount: '9999999' }])
  assert.equal(w.length, 5)
  assert.match(w[0].display, /¥0.300001/)
  assert.match(w[1].display, /USD 0.21/)
  assert.match(w[2].display, /21.01字符，包抵扣 20字符/)
  assert.match(w[3].display, /20秒/)
  assert.doesNotMatch(JSON.stringify(w), /9999999/)
})

test('missing, incomplete and explicitly zero bill readings are distinct', () => {
  assert.match(bill([])[0].display, /暂无/)
  assert.match(bill([row, { ...row, Project: '' }])[0].display, /未合计/)
  assert.match(bill([{ ...row, PayableAmount: '0.0000' }])[0].display, /¥0.00/)
  const missing = bill([{ ...row, Count: null, DeductionCount: undefined, PayableAmount: '' }])
  assert.match(missing[0].display, /金额未知/)
  assert.match(missing[1].display, /用量 未知，包抵扣 未知/)
})

test('packs-only scope follows pages, avoids billing and never passes the voice key to OpenAPI', async () => {
  const get = await account({})
  await mockFetch(({ body }) => result({ PageNumber: body.PageNumber, TotalCount: 2, Packs: [pack] }), async calls => {
    const card = await auth.usage(get)
    assert.deepEqual(calls.map(c => c.body.PageNumber), [1, 2])
    assert.ok(calls.every(c => c.url.searchParams.get('Action') === 'ResourcePacksStatus' &&
      c.body.ProjectName === 'demo' && c.body.ResourceIDs.includes(pack.ResourceID)))
    assert.doesNotMatch(JSON.stringify(calls), /example-voice|example-sk/)
    assert.equal(card.windows.length, 3)
    assert.match(card.windows.at(-1).display, /未启用/)
  })
})

test('bill query uses this Beijing month and survives a denied pack query without exposing errors', async () => {
  const get = await account({ scope: 'bills' })
  await mockFetch(({ body }) => body.BillPeriod
    ? result({ Total: 1, Offset: 0, List: [{ ...row, BillPeriod: body.BillPeriod }] })
    : new Response('example-sk private message', { status: 403 }), async calls => {
    const card = await auth.usage(get)
    assert.equal(calls.length, 2)
    const { body } = calls.find(c => c.url.searchParams.get('Action') === 'ListBillDetail')
    assert.equal(body.BillPeriod, new Date(Date.now() + 28800000).toISOString().slice(0, 7))
    assert.deepEqual(body.Project, ['demo'])
    assert.equal(body.IgnoreZero, 0)
    assert.equal(body.GroupPeriod, 2)
    assert.match(card.windows[0].display, /授权/)
    assert.match(card.windows[1].display, /¥0.21/)
    assert.equal(card.signIn, 'kept')
    assert.doesNotMatch(JSON.stringify(card), /example-|private/)
  })
})

test('partial pages and billing warnings suppress the result', async () => {
  for (const response of [{ TotalCount: 2, Packs: [] }, { TotalCount: 2, Packs: [pack], PageNumber: 1 },
    { TotalCount: 1, Packs: [pack], Warning: 'private: filter ignored' }]) {
    await mockFetch(() => result(response), () =>
      assert.rejects(readPages('ResourcePacksStatus', {}, inputs), /分页不完整|筛选条件/))
  }
  await mockFetch(({ body }) => result({ Total: 2, Offset: body.Offset, List: [row] }), async calls => {
    assert.equal((await readPages('ListBillDetail', {}, inputs)).length, 2)
    assert.deepEqual(calls.map(c => c.body.Offset), [0, 1])
  })
})
