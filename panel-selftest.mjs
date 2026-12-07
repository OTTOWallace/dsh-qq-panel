/**
 * dsh-qq-panel 服务端离线自测（不重启 Web、不碰真实配置的最终状态）
 *
 * 覆盖：鉴权回环限制、/state 脱敏、/save 原子写与备份、群号严格解析、
 *       白名单清空二次确认、版本冲突、请求体上限。
 *
 * 运行：node /root/plugins/dsh-qq-panel/panel-selftest.mjs
 */
import { Readable } from 'node:stream'
import { readFileSync, writeFileSync, copyFileSync, existsSync, unlinkSync } from 'node:fs'
import plugin, { FIELD_POLICY } from './lib/index.js'

const CONFIG = '/root/qq-dsh-bridge/config.json'
const original = readFileSync(CONFIG, 'utf8')

let failed = 0
const ok = (cond, msg) => {
  console.log(`${cond ? '✓' : '✗'} ${msg}`)
  if (!cond) failed++
}

function makeReq({ method = 'GET', url = '/api/qq-panel/state', body = null, headers = {}, addr = '127.0.0.1' } = {}) {
  const req = Readable.from(body ? [Buffer.from(body)] : [])
  req.method = method
  req.url = url
  req.headers = { ...(body ? { 'content-length': String(Buffer.byteLength(body)) } : {}), ...headers }
  req.socket = { remoteAddress: addr }
  return req
}

function makeRes() {
  const state = { status: 0, headers: {}, body: '' }
  return {
    writeHead(code, headers) { state.status = code; Object.assign(state.headers, headers || {}) },
    end(chunk) { if (chunk !== undefined) state.body += chunk },
    state,
  }
}

let route = null
const ctx = {
  webServer: { register: (r) => { route = r; return () => {} } },
  effect: (cb) => cb(),
  get: () => undefined,
}
plugin.apply(ctx)

const call = async (opts) => {
  const res = makeRes()
  await route.handler(makeReq(opts), res)
  let data = null
  try { data = JSON.parse(res.state.body) } catch {}
  return { status: res.state.status, data, raw: res.state.body }
}

const post = (routePath, payload, extra = {}) =>
  call({
    method: 'POST',
    url: '/api/qq-panel' + routePath,
    body: JSON.stringify(payload),
    headers: { 'content-type': 'application/json', 'x-qq-panel': '1' },
    ...extra,
  })

try {
  // 0) 配置字段全覆盖校验：config 里每个叶子都必须显式登记为 可写/只读/隐藏
  //    这条防的是「代码加了配置字段，但忘了同步面板」——本项目已经踩过一次（session.outbound）
  {
    const cfg = JSON.parse(readFileSync(CONFIG, 'utf8'))
    const leaves = []
    ;(function walk(o, pre) {
      for (const [k, v] of Object.entries(o)) {
        const path = pre ? `${pre}.${k}` : k
        if (v && typeof v === 'object' && !Array.isArray(v)) walk(v, path)
        else leaves.push(path)
      }
    })(cfg, '')
    const known = new Set([...FIELD_POLICY.editable, ...FIELD_POLICY.readonly, ...FIELD_POLICY.hidden])
    const missing = leaves.filter((k) => !known.has(k))
    ok(missing.length === 0,
      `配置字段全覆盖（${leaves.length} 个叶子，未登记 ${missing.length}${missing.length ? '：' + missing.slice(0, 6).join(', ') : ''}）`)
  }

  // 1) 路由已注册为 prefix
  ok(route?.kind === 'prefix' && route?.path === '/api/qq-panel', '注册 prefix 路由 /api/qq-panel')

  // 2) 非回环来源直接拒绝（没有 connection 服务时的兜底）
  const denied = await call({ addr: '10.1.2.3' })
  ok(denied.status === 403 && denied.data?.ok === false, `非本机来源被拒绝（HTTP ${denied.status}）`)

  // 3) /state 只投影 EDITABLE 字段，不漏 bilibili.cookie 等
  const st = await call({})
  ok(st.status === 200 && st.data?.ok === true, '/state 返回 200')
  ok(typeof st.data?.version === 'string' && st.data.version.length === 16, `/state 带版本指纹 v${String(st.data?.version).slice(0, 8)}`)
  ok(st.data?.config?.['whitelist'] !== undefined, '/state 返回白名单字段')
  ok(st.data?.config?.['bilibili']?.cookie === undefined, '/state 不返回 bilibili.cookie')
  ok(st.data?.config?.['voice']?.voiceId !== undefined, '/state 返回可编辑字段 voice.voiceId')
  const version = st.data.version

  // 3.2) /page 返回完整 HTML，且内嵌脚本语法可解析（防白屏）
  const page = await call({ url: '/api/qq-panel/page' })
  ok(page.status === 200 && page.raw.includes('保存并重启'), '/page 返回 200 且含主按钮')
  const m = page.raw.match(/<script>([\s\S]*)<\/script>/)
  let scriptOk = false
  let scriptErr = ''
  try { if (m) { new Function(m[1]); scriptOk = true } } catch (e) { scriptErr = e.message }
  ok(scriptOk, '前端脚本语法可解析' + (scriptOk ? '' : '：' + scriptErr))

  // 3.5) 非 JSON Content-Type 被拒（挡跨站简单请求）
  const plain = await call({
    method: 'POST', url: '/api/qq-panel/save',
    body: JSON.stringify({ patch: { 'voice.maxChunks': 4 } }),
    headers: { 'content-type': 'text/plain', 'x-qq-panel': '1' },
  })
  ok(plain.status === 400 && /application\/json/.test(plain.data?.error || ''), '非 JSON Content-Type 被拒')

  // 3.6) 写操作缺少自定义头被拒（fail-closed，挡跨站简单请求）
  const noHeader = await call({
    method: 'POST', url: '/api/qq-panel/save',
    body: JSON.stringify({ patch: { 'voice.maxChunks': 4 }, expectedVersion: 'x' }),
    headers: { 'content-type': 'application/json' },
  })
  ok(noHeader.status === 403, `缺少 x-qq-panel 头的写请求被拒（HTTP ${noHeader.status}）`)

  // 3.7) 缺少 expectedVersion → 428
  const noVersion = await call({
    method: 'POST', url: '/api/qq-panel/save',
    body: JSON.stringify({ patch: { 'voice.maxChunks': 4 } }),
    headers: { 'content-type': 'application/json', 'x-qq-panel': '1' },
  })
  ok(noVersion.status === 428, `缺少 expectedVersion 返回 428（实际 ${noVersion.status}）`)

  // 4) 群号严格解析：脏值整体拒绝
  const dirty = await post('/save', { patch: { 'whitelist.groupIds': '1,2,abc' }, expectedVersion: version })
  ok(dirty.status === 400 && /非法群号/.test(dirty.data?.error || ''), `脏群号被拒：${dirty.data?.error?.slice(0, 40)}`)

  const neg = await post('/save', { patch: { 'bilibili.groupIds': '-1' }, expectedVersion: version })
  ok(neg.status === 400, '负数群号被拒')

  // 5) 白名单"非空 → 空"必须二次确认
  const clear = await post('/save', { patch: { 'whitelist.groupIds': '' }, expectedVersion: version })
  ok(clear.status === 400 && clear.data?.needsConfirm === 'emptyWhitelist', '清空白名单被拦下并要求确认')

  // 6) 正常保存一项无风险字段（voice.maxChunks），并确认原子写生效
  const before = JSON.parse(readFileSync(CONFIG, 'utf8'))
  const targetVal = Number(before.voice?.maxChunks) === 4 ? 5 : 4
  const saved = await post('/save', { patch: { 'voice.maxChunks': targetVal }, expectedVersion: version })
  ok(saved.status === 200 && saved.data?.saved === true, `保存 voice.maxChunks=${targetVal} 成功`)
  ok(saved.data?.backedUp === true, '写前已备份')
  const afterCfg = JSON.parse(readFileSync(CONFIG, 'utf8'))
  ok(Number(afterCfg.voice?.maxChunks) === targetVal, '磁盘上的值已更新')
  ok(saved.data?.restarted === false, '未带 restart 时不重启')

  // 7) 版本冲突（拿旧 version 再存一次）
  const conflict = await post('/save', { patch: { 'voice.maxChunks': 3 }, expectedVersion: version })
  ok(conflict.status === 409, `旧版本号写入被拒（HTTP ${conflict.status}）`)

  // 8) 未知字段拒绝
  const unknown = await post('/save', { patch: { 'security.admin': true }, expectedVersion: saved.data.version })
  ok(unknown.status === 400 && /不允许/.test(unknown.data?.error || ''), '非白名单字段被拒')

  // 9) 请求体上限
  const huge = await post('/save', { patch: { 'voice.model': 'x'.repeat(40 * 1024) } })
  ok(huge.status === 413, `超大请求体被拒（HTTP ${huge.status}）`)

  // 9.5) 整数字段拒绝小数、0x 与布尔
  const verNow = (await call({})).data.version
  const frac = await post('/save', { patch: { 'voice.maxChunks': 2.5 }, expectedVersion: verNow })
  ok(frac.status === 400 && /整数/.test(frac.data?.error || ''), '整数字段拒绝小数')
  const hex = await post('/save', { patch: { 'bilibili.quality': '0x10' }, expectedVersion: verNow })
  ok(hex.status === 400, '数字字段拒绝 0x16 这类伪数字')
  const boolNum = await post('/save', { patch: { 'voice.maxSeconds': true }, expectedVersion: verNow })
  ok(boolNum.status === 400, '数字字段拒绝布尔')

  // 9.6) bilibili.groupIds 留空 = 继承白名单（null），不是"无群匹配"
  const inherit = await post('/save', { patch: { 'bilibili.groupIds': '' }, expectedVersion: verNow })
  const diskBili = JSON.parse(readFileSync(CONFIG, 'utf8')).bilibili?.groupIds
  ok(inherit.status === 200 && diskBili === null, `bilibili 留空写成 null（继承），实际 ${JSON.stringify(diskBili)}`)

  // 9.7) 新字段：range 数组、私聊准入、B站窗口
  const v2 = (await call({})).data.version
  const rangeOk = await post('/save', { patch: { 'session.replyDelayMs': [2000, 500] }, expectedVersion: v2 })
  ok(rangeOk.status === 200, `range 字段保存成功（HTTP ${rangeOk.status}）`)
  const diskDelay = JSON.parse(readFileSync(CONFIG, 'utf8')).session?.replyDelayMs
  ok(Array.isArray(diskDelay) && diskDelay[0] === 500 && diskDelay[1] === 2000,
    `range 自动纠正顺序：[${diskDelay}]`)

  const v3 = (await call({})).data.version
  const rangeBad = await post('/save', { patch: { 'session.replyDelayMs': '1,2,3' }, expectedVersion: v3 })
  ok(rangeBad.status === 400, 'range 字段三个数字被拒')

  const v4 = (await call({})).data.version
  const modeOk = await post('/save', { patch: { 'privateAllow.mode': 'allowlist' }, expectedVersion: v4 })
  ok(modeOk.status === 200, 'privateAllow.mode 可切换')
  const v5 = (await call({})).data.version
  const modeBad = await post('/save', { patch: { 'privateAllow.mode': 'nobody' }, expectedVersion: v5 })
  ok(modeBad.status === 400, '非法 enum 被拒')

  // 高危字段必须不可写
  const v6 = (await call({})).data.version
  const rootFallback = await post('/save', { patch: { 'dsh.allowRootFallback': true }, expectedVersion: v6 })
  ok(rootFallback.status === 400 && /不允许/.test(rootFallback.data?.error || ''), 'allowRootFallback 不可通过面板写入')

  // 只读状态存在
  const st2 = await call({})
  ok(st2.data?.readonly && 'dsh.allowRootFallback' in st2.data.readonly, '/state 返回只读高危状态')

  // 9.8) 新一批字段：生图/视频/语音范围/黑名单
  const v7 = (await call({})).data.version
  const imgSave = await post('/save', {
    patch: { 'imageGen.maxConcurrent': 2, 'videoGen.resolution': '1080P', 'videoGen.aspectRatio': '9:16', 'deepdark.prewarm': false },
    expectedVersion: v7,
  })
  ok(imgSave.status === 200, `生图/视频字段保存成功（HTTP ${imgSave.status}）`)
  const diskVid = JSON.parse(readFileSync(CONFIG, 'utf8')).videoGen
  ok(diskVid.resolution === '1080P' && diskVid.aspectRatio === '9:16', `枚举含冒号也能正确写入：${diskVid.resolution} / ${diskVid.aspectRatio}`)

  const v8 = (await call({})).data.version
  const badEnum = await post('/save', { patch: { 'videoGen.resolution': '4K' }, expectedVersion: v8 })
  ok(badEnum.status === 400, '非法分辨率被拒')

  const v9 = (await call({})).data.version
  const voiceAll = await post('/save', { patch: { 'voice.groupIds': '' }, expectedVersion: v9 })
  const diskVoice = JSON.parse(readFileSync(CONFIG, 'utf8')).voice?.groupIds
  ok(voiceAll.status === 200 && diskVoice === null, `语音群留空写成 null（=全部），实际 ${JSON.stringify(diskVoice)}`)

  // 10) 确认带 confirmEmptyWhitelist 时允许清空（随后立刻还原）
  const forcedVer = (await call({})).data.version
  const forced = await post('/save', {
    patch: { 'whitelist.groupIds': '' },
    expectedVersion: forcedVer,
    confirmEmptyWhitelist: true,
  })
  const forcedOk = forced.status === 200 && Array.isArray(JSON.parse(readFileSync(CONFIG, 'utf8')).whitelist?.groupIds)
    && JSON.parse(readFileSync(CONFIG, 'utf8')).whitelist.groupIds.length === 0
  ok(forcedOk, '带 confirmEmptyWhitelist 时允许清空')
} catch (err) {
  console.log('✗ 自测异常：', err?.stack || err?.message || err)
  failed++
} finally {
  writeFileSync(CONFIG, original, 'utf8')
  console.log('\n已还原原始 config.json')
}

console.log(failed === 0 ? '全部通过（qq-panel 服务端）' : `失败 ${failed} 项`)
process.exit(failed === 0 ? 0 : 1)
