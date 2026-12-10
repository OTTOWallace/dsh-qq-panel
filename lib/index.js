/**
 * dsh-qq-panel —— 宿主端（Web profile）
 *
 * 在 DSH Web 里提供 /api/qq-panel/*：
 *   GET  /state   读取 qq-dsh-bridge 的 config.json + 服务状态 + 最近日志
 *   POST /save    合并写入 config.json（白名单字段，写前备份）
 *   POST /restart 重启 qq-dsh-bridge（systemd）
 *   GET  /page    自包含的配置表单页面（由设置页 iframe 承载）
 *
 * 只操作桥接自己的配置文件，不碰 DSH profile。
 */
import { readFile, writeFile, rename, readdir, unlink, open } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const exec = promisify(execFile)

const BRIDGE_DIR = '/root/qq-dsh-bridge'
const CONFIG = `${BRIDGE_DIR}/config.json`
const SERVICE = 'qq-dsh-bridge'
const MAX_BODY_BYTES = 32 * 1024      // /save 请求体上限，防止内存打爆
const MAX_BACKUPS = 20                // .bak-panel-* 只留最近 20 份
const MAX_GROUP_IDS = 200
const GROUP_ID_RE = /^\d{1,15}$/

// 允许面板修改的字段（白名单，避免手滑把结构写坏）
const EDITABLE = {
  'voice.provider': 'enum:bibibobo,dashscope',
  'voice.model': 'string',
  'voice.voiceId': 'string',
  'voice.workspaceId': 'string',
  'voice.rate': 'number:0.5,2.5',
  'voice.pitch': 'number:0.5,2',
  'voice.toneMode': 'enum:keep,all1,all4,alt14,alt41,chunk1,chunk4,word1,word4',
  'voice.charsPerSecond': 'number:1,20',
  'voice.maxChunks': 'int:1,10',
  'voice.maxSeconds': 'int:10,120',
  'voice.enabled': 'boolean',
  'session.maxContextMessages': 'int:0,1000',
  'session.maxReplyLength': 'int:200,20000',
  'session.replyTimeoutMs': 'int:30000,900000',
  'deepdark.model': 'string',
  'deepdark.reasoningEffort': 'enum:low,medium,high,xhigh,max',
  'deepdark.showReasoning': 'boolean',
  'deepdark.showReasoningInGroup': 'boolean',
  'deepdark.groupAllowAll': 'boolean',
  'deepdark.groupIds': 'groups',
  'whitelist.groupIds': 'groups',
  'bilibili.enabled': 'boolean',
  'bilibili.groupIds': 'groups',
  'bilibili.requireAt': 'boolean',
  'bilibili.privateEnabled': 'boolean',
  'bilibili.quality': 'int:16,127',
  'bilibili.maxSizeMb': 'int:5,500',
  'imageGen.enabled': 'boolean',
  'videoGen.enabled': 'boolean',
  // ---- 私聊准入与限流（救火优先级最高）----
  'privateAllow.mode': 'enum:all,allowlist',
  'privateAllow.userIds': 'groups',
  'privateAllow.sensitiveRequireOwner': 'boolean',
  'session.privateRateLimitPerMin': 'int:0,120',
  // ---- 会话上下文与流控 ----
  'session.replyDelayMs': 'range:0,10000',
  'session.maxQueue': 'int:0,50',
  'session.maxContextTokens': 'int:8000,131072',
  'session.privateMaxContextMessages': 'int:0,1000',
  // ---- B站自动发送 ----
  'bilibili.intentWindowMs': 'int:0,600000',
  'bilibili.sendCooldownMs': 'int:0,3600000',
  'bilibili.intentSameSender': 'boolean',
  // 私聊 B站（fail-closed：白名单为空 = 私聊不处理）
  'bilibili.privateAllowList': 'groups',
  'bilibili.privateCacheTtlMs': 'int:60000,3600000',
  // 视频分析（五家评审定稿参数）
  'bilibili.analyze.enabled': 'boolean',
  'bilibili.analyze.maxDurationSec': 'int:60,7200',
  'bilibili.analyze.maxBytes': 'int:10000000,1000000000',
  'bilibili.analyze.maxEdge': 'int:512,1536',
  'bilibili.analyze.cooldownMs': 'int:0,600000',
  'bilibili.downloadTimeoutMs': 'int:60000,1800000',
  // ---- 语音并发 ----
  'voice.maxConcurrency': 'int:1,8',
  'voice.maxPending': 'int:1,20',
  // ---- 生图 ----
  'imageGen.trigger': 'string',
  'imageGen.requireAt': 'boolean',
  'imageGen.privateNatural': 'boolean',
  'imageGen.groupNatural': 'boolean',
  'imageGen.model': 'string',
  'imageGen.size': 'string',
  'imageGen.maxConcurrent': 'int:1,5',
  'imageGen.timeoutMs': 'int:60000,600000',
  'imageGen.cooldownMs': 'int:0,3600000',
  // ---- 视频 ----
  'videoGen.resolution': 'enum:480P,720P,1080P',
  'videoGen.seconds': 'int:2,30',
  'videoGen.aspectRatio': 'enum:16:9,9:16,1:1',
  'videoGen.maxRefImages': 'int:1,10',
  'videoGen.maxConcurrent': 'int:1,3',
  'videoGen.cooldownMs': 'int:0,3600000',
  'videoGen.dailyLimitPerUser': 'int:0,50',
  'videoGen.privateNatural': 'boolean',
  'videoGen.groupNatural': 'boolean',
  // ---- 语音范围（空 = 全部）----
  'voice.groupIds': 'groups',
  'voice.privateUserIds': 'groups',
  'voice.skipDeepdark': 'boolean',
  // ---- 会话行为 ----
  'session.perUserInGroup': 'boolean',
  'session.autoResetOnRefusal': 'boolean',
  'session.autoResetOnContextError': 'boolean',
  // ---- 深度模式 ----
  'deepdark.prewarm': 'boolean',
  'deepdark.maxReasonLength': 'int:0,5000',
  // ---- 出站限流（四家审计：上一轮加了配置但漏上版面）----
  'session.outbound.perMinute': 'int:1,600',
  'session.outbound.perHour': 'int:1,10000',
  'session.outbound.enforce': 'boolean',
  // ---- agent 模型（改错起不来，面板只给 model）----
  'dsh.model': 'string',
  // ---- 深模式 ----
  'deepdark.trigger': 'string',
  'deepdark.reasoningLanguage': 'string',
  // ---- 生图细节 ----
  'imageGen.n': 'int:1,4',
  'imageGen.shrink.maxBytes': 'int:0,20000000',
  'imageGen.shrink.maxEdge': 'int:256,2048',
  'imageGen.contextImageBatchMinutes': 'int:1,60',
  'imageGen.contextImageBurstGapSeconds': 'int:5,600',
  // ---- 视频细节 ----
  'videoGen.model': 'string',
  'videoGen.fallbackModel': 'string',
  'videoGen.personaCrop': 'boolean',
  'videoGen.retryOnPolicy': 'boolean',
  'videoGen.maxPolicyRetry': 'int:0,5',
  // ---- 语音 ----
  'voice.instruction': 'string',
  // ---- 黑名单与告警 ----
  'blacklist.userIds': 'groups',
  'blacklist.groupIds': 'groups',
  'quotaAlert.thresholdUsd': 'number:0,100',
  'quotaAlert.cooldownMinutes': 'int:0,1440',
}

// 只读展示（看得见、改不了）：路径/上游地址/提权入口/凭据状态
const READONLY_DISPLAY = [
  'onebot.wsUrl', 'dsh.provider', 'dsh.cwd', 'privateAdmin.userIds',
  'bilibili.cookie', 'bilibili.downloadDir',
  'imageGen.baseURL', 'imageGen.imageDir',
  'videoGen.baseURL', 'videoGen.videoDir',
  'voice.apiBaseURL', 'voice.voiceDir',
  // 这三项在 /state 的 readonly 里展示，不能通过面板写
  'dsh.allowRootFallback', 'deepdark.permissionMode', 'session.maxConcurrentTurns',
];

// 完全不在面板出现（实现细节 / 改错就断链 / 无运维价值）
// 这张表存在的意义：让"配置有、面板没有"变成显式决定，而不是遗漏。
const HIDDEN_FIELDS = [
  'onebot.reconnectDelayMs',       // 重连退避，属底层
  'videoGen.pollIntervalMs',        // 轮询节奏，改了易触发上游限流
  'videoGen.maxWaitMs',             // 单任务最长等待
  'voice.voice', 'voice.step', 'voice.sampleRate',  // bibibobo 本地合成参数
  'voice.timeoutMs',                // HTTP 超时，日常无需调
];

// 三张策略表合并导出，供 panel-selftest 做「配置字段全覆盖」校验：
// 任何新增的 config 字段若没在这里登记，测试会失败——这就堵住了"加了配置忘同步面板"。
export const FIELD_POLICY = Object.freeze({
  editable: Object.keys(EDITABLE),
  readonly: READONLY_DISPLAY,
  hidden: HIDDEN_FIELDS,
});

function deepGet(obj, path) {
  return path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj)
}
function deepSet(obj, path, value) {
  const keys = path.split('.')
  let cur = obj
  for (let i = 0; i < keys.length - 1; i++) {
    if (typeof cur[keys[i]] !== 'object' || cur[keys[i]] === null) cur[keys[i]] = {}
    cur = cur[keys[i]]
  }
  cur[keys[keys.length - 1]] = value
}

function badRequest(message, extra) {
  const err = new Error(message)
  err.status = 400
  if (extra) Object.assign(err, extra)
  return err
}

/** 群号数组：只接受十进制正整数，坏值整体拒绝（绝不"部分成功"写进配置）。 */
function parseGroupIds(path, raw) {
  const nullable = path === 'bilibili.groupIds'
    || path === 'voice.groupIds'
    || path === 'voice.privateUserIds'
  // bilibili：留空 / 填 0 = 继承群白名单（要停止搬运请关掉 bilibili.enabled）
  if (nullable) {
    const probe = Array.isArray(raw) ? raw.join(',') : String(raw ?? '').trim()
    if (!probe || probe === '0') return null
  }
  // 其余字段 null/undefined 视为清空
  if (raw === null || raw === undefined) return path === 'bilibili.groupIds' ? null : []
  const tokens = Array.isArray(raw)
    ? raw.map((x) => String(x).trim())
    : String(raw).split(/[,，\s]+/).map((x) => x.trim())
  const out = []
  for (const t of tokens) {
    if (!t) continue
    if (!GROUP_ID_RE.test(t)) throw badRequest(`${path} 含非法群号「${t.slice(0, 20)}」：只能是纯数字`)
    const n = Number(t)
    if (!Number.isSafeInteger(n) || n <= 0) throw badRequest(`${path} 群号超出范围：${t}`)
    if (!out.includes(n)) out.push(n)
  }
  if (out.length > MAX_GROUP_IDS) throw badRequest(`${path} 群号过多（上限 ${MAX_GROUP_IDS}）`)
  return out
}

function coerce(path, rule, raw) {
  // 用第一个冒号切分：enum 的值里可能含冒号（如 16:9）
  const ruleText = String(rule)
  const sep = ruleText.indexOf(':')
  const kind = sep < 0 ? ruleText : ruleText.slice(0, sep)
  const arg = sep < 0 ? '' : ruleText.slice(sep + 1)
  if (kind === 'boolean') {
    if (raw === true || raw === 'true') return true
    if (raw === false || raw === 'false') return false
    throw badRequest(`${path} 只接受 true / false`)
  }
  if (kind === 'enum') {
    const list = arg.split(',')
    if (!list.includes(String(raw))) throw badRequest(`${path} 只允许 ${list.join(' / ')}`)
    return String(raw)
  }
  if (kind === 'number' || kind === 'int') {
    const [min, max] = arg.split(',').map(Number)
    if (raw === '' || raw === null || raw === undefined) throw badRequest(`${path} 不能为空`)
    const text = typeof raw === 'number' ? String(raw) : String(raw).trim()
    if (!/^-?\d+(?:\.\d+)?$/.test(text)) throw badRequest(`${path} 必须是数字（不接受 0x10 / true / 数组）`)
    const n = Number(text)
    if (!Number.isFinite(n)) throw badRequest(`${path} 必须是数字`)
    if (kind === 'int' && !Number.isInteger(n)) throw badRequest(`${path} 必须是整数`)
    if (n < min || n > max) throw badRequest(`${path} 取值要在 ${min}~${max}`)
    return n
  }
  if (kind === 'range') {
    const [min, max] = arg.split(',').map(Number)
    const parts = Array.isArray(raw)
      ? raw
      : String(raw ?? '').split(/[,，\s]+/).map((x) => x.trim()).filter(Boolean)
    if (parts.length !== 2) throw badRequest(`${path} 需要两个数字，用逗号分隔（如 600,2000）`)
    const nums = parts.map((x) => {
      const t = String(x).trim()
      if (!/^-?\d+(?:\.\d+)?$/.test(t)) throw badRequest(`${path} 必须是数字`)
      const n = Number(t)
      if (!Number.isFinite(n) || n < min || n > max) throw badRequest(`${path} 取值要在 ${min}~${max}`)
      return Math.round(n)
    })
    return nums[0] <= nums[1] ? nums : [nums[1], nums[0]]   // 小的在前，反填自动纠正
  }
  if (kind === 'groups') return parseGroupIds(path, raw)
  if (kind === 'string') {
    if (typeof raw !== 'string') throw badRequest(`${path} 必须是字符串`)
    if (raw.length > 200) throw badRequest(`${path} 太长（>200 字符）`)
    return raw
  }
  throw badRequest(`${path} 的字段类型未知：${rule}`)
}

async function readConfigText() {
  return await readFile(CONFIG, 'utf8')
}

async function readConfig() {
  return JSON.parse(await readConfigText())
}

/** 配置版本指纹：用于 /save 的读-改-写竞态检测（乐观锁）。 */
function versionOf(text) {
  return createHash('sha256').update(text).digest('hex').slice(0, 16)
}

/** 原子写：临时文件（0600）→ rename，避免写一半断电留下截断 JSON。 */
async function writeConfigAtomic(text) {
  const tmp = `${CONFIG}.tmp-${process.pid}-${Date.now()}`
  const fh = await open(tmp, 'w', 0o600)
  try {
    await fh.writeFile(text, 'utf8')
    await fh.sync()          // 先落盘再 rename，断电也不会留下半份 JSON
  } finally {
    await fh.close()
  }
  try {
    await rename(tmp, CONFIG)
  } catch (err) {
    await unlink(tmp).catch(() => {})
    throw err
  }
}

/** 串行化 /save：避免两个请求读-改-写互相覆盖。 */
let saveChain = Promise.resolve()
function withSaveLock(fn) {
  const run = saveChain.then(fn, fn)
  saveChain = run.then(() => undefined, () => undefined)
  return run
}

/** 写前备份 + 轮转，只留最近 MAX_BACKUPS 份。 */
async function backupConfig(text) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const rand = Math.random().toString(36).slice(2, 8)
  const file = `${CONFIG}.bak-panel-${stamp}-${process.pid}-${rand}`
  await writeFile(file, text, { encoding: 'utf8', mode: 0o600 })
  try {
    const names = (await readdir(BRIDGE_DIR))
      .filter((n) => n.startsWith('config.json.bak-panel-'))
      .sort()
    for (const n of names.slice(0, Math.max(0, names.length - MAX_BACKUPS))) {
      await unlink(`${BRIDGE_DIR}/${n}`).catch(() => {})
    }
  } catch {}
  return file
}

/** 读取并限制请求体大小。 */
async function readJsonBody(req) {
  const declared = Number(req.headers?.['content-length'] || 0)
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    const err = new Error(`请求体过大（上限 ${MAX_BODY_BYTES} 字节）`)
    err.status = 413
    throw err
  }
  const chunks = []
  let total = 0
  for await (const chunk of req) {
    total += chunk.length
    if (total > MAX_BODY_BYTES) {
      const err = new Error(`请求体过大（上限 ${MAX_BODY_BYTES} 字节）`)
      err.status = 413
      throw err
    }
    chunks.push(chunk)
  }
  const text = Buffer.concat(chunks).toString('utf8') || '{}'
  try {
    return JSON.parse(text)
  } catch {
    throw badRequest('请求体不是合法 JSON')
  }
}

/** 只投影 EDITABLE 里存在的字段：不把整份 config（含 bilibili.cookie 等）交给浏览器。 */
function projectFields(cfg) {
  const out = {}
  for (const p of Object.keys(EDITABLE)) {
    const v = deepGet(cfg, p)
    if (v !== undefined) deepSet(out, p, v)
  }
  return out
}

/** 日志脱敏：抹掉疑似密钥/长十六进制串。 */
function scrubLog(line) {
  return String(line)
    .replace(/\b(sk-[A-Za-z0-9._-]{6,})/g, 'sk-***')
    .replace(/\b[A-Fa-f0-9]{40,}\b/g, '***')
    .replace(/((?:SESSDATA|bili_jct|DedeUserID|access_token|refresh_token|authorization|bearer|token|cookie|apikey|api_key)\s*[=:]\s*)\S+/gi, '$1***')
    .replace(String.raw`\b1[3-9]\d{9}\b`, '[QQ]')
}

/** 真正的重启：检查 systemctl 退出码 + 服务是否真的 active。 */
async function restartBridge() {
  const before = await serviceState()
  try {
    await exec('systemctl', ['restart', SERVICE], { timeout: 30000, maxBuffer: 1 << 20 })
  } catch (err) {
    return { applied: false, service: before, restartError: String(err?.message || err).slice(0, 300) }
  }
  // 等 systemd 真正完成 activate：Type=simple 的服务在返回后仍可能立刻因配置错误崩掉
  await new Promise((resolve) => setTimeout(resolve, 4000))
  const service = await serviceState()
  const activeOk = service.active === 'active'
  const tsChanged = !before.since || service.since !== before.since
  return {
    applied: activeOk && tsChanged,
    service,
    ...(activeOk && tsChanged
      ? {}
      : { restartError: activeOk ? '服务未重新拉起（ActiveEnterTimestamp 未变化）' : `重启后服务状态为 ${service.active}` }),
  }
}

/**
 * 管理路由鉴权：优先用宿主 Connection（Host/Origin + 浏览器会话），
 * 宿主没有该服务时退化为"仅本机回环"——3081 本身只绑 127.0.0.1。
 */
function authorize(ctx, req) {
  let conn
  try { conn = ctx.get?.('connection') ?? ctx.connection } catch { conn = undefined }
  if (conn && typeof conn.requestRejection === 'function') {
    const rejection = conn.requestRejection(req)
    return rejection === undefined ? undefined : rejection
  }
  // fail-closed：没有宿主鉴权可用时（网关反代也让来源显示为 127.0.0.1），
  // 写操作额外要求自定义头——浏览器跨站"简单请求"无法携带自定义头，等于挡住 CSRF。
  const addr = req.socket?.remoteAddress || ''
  const loopback = addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1'
  if (!loopback) return 403
  const method = String(req.method || 'GET').toUpperCase()
  const isWrite = method !== 'GET' && method !== 'HEAD'
  if (isWrite && String(req.headers?.['x-qq-panel'] || '') !== '1') return 403
  return undefined
}

async function serviceState() {
  const [active, since] = await Promise.all([
    exec('systemctl', ['is-active', SERVICE]).then((r) => r.stdout.trim()).catch((e) => String(e.stdout || '').trim() || 'unknown'),
    exec('systemctl', ['show', SERVICE, '-p', 'ActiveEnterTimestamp', '--value']).then((r) => r.stdout.trim()).catch(() => ''),
  ])
  return { active, since }
}

async function recentLogs(n = 12) {
  return exec('journalctl', ['-u', SERVICE, '-n', String(n), '--no-pager', '-o', 'cat'])
    .then((r) => r.stdout.split('\n').filter(Boolean))
    .catch(() => [])
}

function json(res, code, body) {
  const data = JSON.stringify(body)
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(data)
}

export default {
  name: 'qq-panel',
  inject: ['webServer'],

  apply(ctx) {
    const handler = async (req, res) => {
      const route = (req.url ?? '').split('?')[0].slice('/api/qq-panel'.length) || '/'

      // 管理路由一律先过宿主的 Host/Origin + 浏览器会话校验
      const rejection = authorize(ctx, req)
      if (rejection !== undefined) {
        return json(res, rejection, {
          ok: false,
          error: rejection === 401 ? '需要登录后才能改配置' : '来源被拒绝（Host/Origin 校验失败）',
        })
      }

      try {
        if (route === '/state' && req.method === 'GET') {
          const text = await readConfigText()
          const cfg = JSON.parse(text)
          const service = await serviceState()
          const logs = await recentLogs()
          return json(res, 200, {
            ok: true,
            service,
            version: versionOf(text),
            config: projectFields(cfg),
            fields: EDITABLE,
            // 只读展示：能看不能改，要动请直接改 config.json
            readonly: {
              'dsh.allowRootFallback': cfg.dsh?.allowRootFallback === true,
              'session.maxConcurrentTurns': cfg.session?.maxConcurrentTurns,
              'deepdark.permissionMode': cfg.deepdark?.permissionMode,
              'privateAdmin.count': Array.isArray(cfg.privateAdmin?.userIds) ? cfg.privateAdmin.userIds.length : 0,
              'bilibili.cookieConfigured': typeof cfg.bilibili?.cookie === 'string' && cfg.bilibili.cookie.trim() !== '',
            },
            logs: logs.map(scrubLog),
          })
        }

        if (route === '/save' && req.method === 'POST') {
          // 只接受 JSON：浏览器跨站的"简单请求"（text/plain / 表单）会在预检前就被这一步挡掉
          const ctype = String(req.headers?.['content-type'] || '')
          if (!ctype.includes('application/json')) throw badRequest('需要 Content-Type: application/json')

          return await withSaveLock(async () => {
            const body = await readJsonBody(req)
            const patch = body.patch
            if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw badRequest('patch 必须是对象')

            const text = await readConfigText()
            const currentVersion = versionOf(text)
            if (!body.expectedVersion) {
              return json(res, 428, { ok: false, error: '缺少 expectedVersion，请刷新页面后重试', version: currentVersion })
            }
            if (body.expectedVersion !== currentVersion) {
              return json(res, 409, {
                ok: false,
                error: '配置文件已被其它操作改过，请刷新页面后再改（本次未写入任何内容）',
                version: currentVersion,
              })
            }

            const prev = JSON.parse(text)
            const cfg = JSON.parse(text)
            const changed = []
            for (const [path, value] of Object.entries(patch)) {
              if (!Object.hasOwn(EDITABLE, path)) throw badRequest(`字段 ${path} 不允许通过面板修改`)
              const next = coerce(path, EDITABLE[path], value)
              if (JSON.stringify(deepGet(cfg, path)) !== JSON.stringify(next)) changed.push(path)
              deepSet(cfg, path, next)
            }

            // 白名单"非空 → 空"是灾难性操作（所有群消息会被静默丢弃），必须二次确认
            const prevWl = Array.isArray(prev.whitelist?.groupIds) ? prev.whitelist.groupIds : []
            const nextWl = Array.isArray(cfg.whitelist?.groupIds) ? cfg.whitelist.groupIds : []
            if (prevWl.length > 0 && nextWl.length === 0 && body.confirmEmptyWhitelist !== true) {
              return json(res, 400, {
                ok: false,
                needsConfirm: 'emptyWhitelist',
                error: `群白名单将从 ${prevWl.length} 个群变成空，所有群消息都会被忽略。确认清空请带 confirmEmptyWhitelist:true 重发`,
              })
            }

            const warnings = []
            if (nextWl.length === 0) warnings.push('群白名单为空：所有群消息都会被忽略（只响应私聊）')
            const biliGroups = cfg.bilibili?.groupIds
            if (biliGroups === null || biliGroups === undefined) warnings.push('B 站转发群未指定，当前继承群白名单')
            else if (Array.isArray(biliGroups) && biliGroups.length === 0) warnings.push('B 站转发群为空：没有任何群会自动搬运 B 站视频')

            const saved = JSON.stringify(cfg) !== JSON.stringify(prev)
            const nextText = JSON.stringify(cfg, null, 2) + '\n'
            if (saved) {
              await backupConfig(text)
              await writeConfigAtomic(nextText)
            }

            let restart = { applied: false }
            if (body.restart === true) restart = await restartBridge()

            return json(res, 200, {
              ok: true,
              saved,
              changed,
              warnings,
              backedUp: saved,
              version: versionOf(nextText),
              restarted: restart.applied === true,
              ...(restart.restartError ? { restartError: restart.restartError } : {}),
            })
          })
        }

        if (route === '/restart' && req.method === 'POST') {
          const restart = await restartBridge()
          return json(res, 200, {
            ok: restart.applied === true,
            restarted: restart.applied === true,
            service: restart.service,
            ...(restart.restartError ? { error: restart.restartError } : {}),
          })
        }

        if (route === '/page' && req.method === 'GET') {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
          return res.end(PAGE_HTML)
        }

        return json(res, 404, { ok: false, error: 'unknown route' })
      } catch (err) {
        const status = Number(err?.status)
        if (Number.isInteger(status) && status >= 400 && status < 500) {
          return json(res, status, { ok: false, error: err?.message || String(err) })
        }
        console.error('[qq-panel] 未预期错误:', err?.stack || err?.message || err)
        return json(res, 500, { ok: false, error: '面板内部错误，详见 dsh-web 日志' })
      }
    }

    // 用 ctx.effect 绑定插件生命周期：插件卸载/热重载时注销路由，避免重复注册抛错
    const routeDef = { kind: 'prefix', path: '/api/qq-panel', handler }
    if (typeof ctx.effect === 'function') {
      ctx.effect(() => {
        const dispose = ctx.webServer.register(routeDef)
        return () => { try { dispose?.() } catch {} }
      })
    } else {
      ctx.webServer.register(routeDef)
    }
  },
}

const PAGE_HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>QQ 桥接配置</title>
<style>
  :root{color-scheme:light dark}
  body{margin:0;padding:16px;font:13px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"PingFang SC","Microsoft YaHei",sans-serif;background:transparent;color:inherit}
  h2{font-size:15px;margin:0 0 4px}
  .sub{opacity:.62;font-size:12px;margin-bottom:14px}
  fieldset{border:1px solid rgba(128,128,128,.28);border-radius:10px;padding:12px 14px;margin:0 0 12px}
  legend{padding:0 6px;font-weight:600;font-size:12px;opacity:.85}
  .grid{display:grid;grid-template-columns:180px minmax(0,1fr);gap:8px 12px;align-items:center}
  label{font-size:12px;opacity:.8}
  input,select{width:100%;box-sizing:border-box;padding:6px 8px;border-radius:8px;border:1px solid rgba(128,128,128,.35);background:rgba(128,128,128,.08);color:inherit;font:inherit}
  input[type=checkbox]{width:auto}
  .row{display:flex;gap:8px;flex-wrap:wrap;margin-top:10px}
  button{padding:7px 14px;border-radius:8px;border:1px solid rgba(128,128,128,.35);background:rgba(128,128,128,.12);color:inherit;font:inherit;cursor:pointer}
  button.primary{background:#2f6fed;border-color:#2f6fed;color:#fff}
  .badge{display:inline-block;padding:1px 8px;border-radius:999px;font-size:11px;border:1px solid rgba(128,128,128,.35)}
  .ok{color:#12874a;border-color:#12874a}
  .bad{color:#c0392b;border-color:#c0392b}
  pre{margin:8px 0 0;padding:10px;border-radius:8px;background:rgba(128,128,128,.1);max-height:180px;overflow:auto;font-size:11px;white-space:pre-wrap}
  .range2{display:flex;gap:6px;align-items:center}
  .range2 input{flex:1}
  .ro-warn{color:#c0392b;font-weight:600}
  .toast{position:sticky;bottom:0;margin-top:10px;padding:8px 12px;border-radius:8px;font-size:12px;display:none}
  .toast.show{display:block}
</style></head>
<body>
<h2>QQ 桥接配置</h2>
<div class="sub">直接改 <code>/root/qq-dsh-bridge/config.json</code>；写前自动备份 <code>.bak-panel-*</code>（保留最近 20 份）。桥接只在启动时读配置，<b>改完必须重启才生效</b>；只提交你真正改过的字段。</div>
<div id="status" class="sub">加载中…</div>

<fieldset><legend>私聊准入与限流</legend>
  <div class="grid">
    <label>准入模式</label><div><select data-k="privateAllow.mode">
      <option value="all">all —— 谁私聊都能用（默认）</option>
      <option value="allowlist">allowlist —— 仅管理员 + 名单</option></select></div>
    <label>私聊白名单</label><div><input data-k="privateAllow.userIds" placeholder="逗号分隔 QQ 号（仅 allowlist 生效）"></div>
    <label>媒体能力仅限主人</label><div><input type="checkbox" data-k="privateAllow.sensitiveRequireOwner"></div>
    <label>每人每分钟上限</label><div><input type="number" step="1" data-k="session.privateRateLimitPerMin" placeholder="0 = 不限"></div>
  </div>
</fieldset>

<fieldset><legend>语音（TTS）</legend>
  <div class="grid">
    <label>启用</label><div><input type="checkbox" data-k="voice.enabled"></div>
    <label>通道</label><div><select data-k="voice.provider"><option value="dashscope">dashscope（百炼）</option><option value="bibibobo">bibibobo（本地音节）</option></select></div>
    <label>模型</label><div><input data-k="voice.model"></div>
    <label>音色 ID</label><div><input data-k="voice.voiceId"></div>
    <label>业务空间</label><div><input data-k="voice.workspaceId"></div>
    <label>语速 rate</label><div><input type="number" step="0.1" data-k="voice.rate"></div>
    <label>音调 pitch</label><div><input type="number" step="0.05" data-k="voice.pitch"></div>
    <label>toneMode</label><div><select data-k="voice.toneMode">
      <option>keep</option><option>all1</option><option>all4</option><option>alt14</option><option>alt41</option>
      <option>chunk1</option><option>chunk4</option><option>word1</option><option>word4</option></select></div>
    <label>字/秒</label><div><input type="number" step="0.1" data-k="voice.charsPerSecond"></div>
    <label>最多语音条数</label><div><input type="number" step="1" data-k="voice.maxChunks"></div>
    <label>单条上限(秒)</label><div><input type="number" step="1" data-k="voice.maxSeconds"></div>
    <label>TTS 并发</label><div><input type="number" step="1" data-k="voice.maxConcurrency" placeholder="1~8，默认 2"></div>
    <label>TTS 排队上限</label><div><input type="number" step="1" data-k="voice.maxPending" placeholder="1~20，默认 3"></div>
    <label>语音生效群</label><div><input data-k="voice.groupIds" placeholder="逗号分隔群号；留空 = 所有白名单群"></div>
    <label>语音生效私聊</label><div><input data-k="voice.privateUserIds" placeholder="逗号分隔 QQ；留空 = 所有私聊"></div>
    <label>深模式不发音</label><div><input type="checkbox" data-k="voice.skipDeepdark"></div>
    <label>音色指令</label><div><input data-k="voice.instruction" placeholder="情绪/语气提示，可留空"></div>
  </div>
</fieldset>

<fieldset><legend>深度模式 /deepdark</legend>
  <div class="grid">
    <label>模型</label><div><input data-k="deepdark.model"></div>
    <label>触发词</label><div><input data-k="deepdark.trigger" placeholder="/deepdark，须以 / 开头"></div>
    <label>思考语言</label><div><input data-k="deepdark.reasoningLanguage" placeholder="中文"></div>
    <label>推理档</label><div><select data-k="deepdark.reasoningEffort"><option>low</option><option>medium</option><option>high</option><option>xhigh</option><option>max</option></select></div>
    <label>展示思考(私聊)</label><div><input type="checkbox" data-k="deepdark.showReasoning"></div>
    <label>展示思考(群)</label><div><input type="checkbox" data-k="deepdark.showReasoningInGroup"></div>
    <label>群员也可用</label><div><input type="checkbox" data-k="deepdark.groupAllowAll"></div>
    <label>放行群号</label><div><input data-k="deepdark.groupIds" placeholder="逗号分隔；留空=所有群关闭 /deepdark"></div>
    <label>实例常驻预启动</label><div><input type="checkbox" data-k="deepdark.prewarm"></div>
    <label>思考长度上限</label><div><input type="number" step="100" data-k="deepdark.maxReasonLength" placeholder="0 = 不截断"></div>
  </div>
</fieldset>

<fieldset><legend>生图（GPT Image）</legend>
  <div class="grid">
    <label>启用</label><div><input type="checkbox" data-k="imageGen.enabled"></div>
    <label>触发词</label><div><input data-k="imageGen.trigger" placeholder="/画图"></div>
    <label>群内需 @</label><div><input type="checkbox" data-k="imageGen.requireAt"></div>
    <label>私聊自然语言</label><div><input type="checkbox" data-k="imageGen.privateNatural"></div>
    <label>群内自然语言</label><div><input type="checkbox" data-k="imageGen.groupNatural"></div>
    <label>模型</label><div><input data-k="imageGen.model" placeholder="gpt-image-2"></div>
    <label>出图尺寸</label><div><input data-k="imageGen.size" placeholder="1024x1024"></div>
    <label>同时生成数</label><div><input type="number" step="1" data-k="imageGen.maxConcurrent" placeholder="1~5"></div>
    <label>每人冷却(ms)</label><div><input type="number" step="10000" data-k="imageGen.cooldownMs" placeholder="60000 = 1 分钟"></div>
    <label>单次超时(ms)</label><div><input type="number" step="10000" data-k="imageGen.timeoutMs" placeholder="300000 = 5 分钟"></div>
    <label>单次张数</label><div><input type="number" step="1" data-k="imageGen.n" placeholder="1~4，影响成本"></div>
    <label>大图缩放阈值(字节)</label><div><input type="number" step="100000" data-k="imageGen.shrink.maxBytes" placeholder="0=不缩放；默认 1200000"></div>
    <label>大图缩放长边</label><div><input type="number" step="64" data-k="imageGen.shrink.maxEdge" placeholder="256~2048，默认 1024"></div>
    <label>上下文图窗口(分钟)</label><div><input type="number" step="1" data-k="imageGen.contextImageBatchMinutes"></div>
    <label>连发图片合并(秒)</label><div><input type="number" step="5" data-k="imageGen.contextImageBurstGapSeconds"></div>
  </div>
</fieldset>

<fieldset><legend>生视频（Wan 3.0）</legend>
  <div class="grid">
    <label>启用</label><div><input type="checkbox" data-k="videoGen.enabled"></div>
    <label>分辨率</label><div><select data-k="videoGen.resolution"><option>480P</option><option>720P</option><option>1080P</option></select></div>
    <label>默认时长(秒)</label><div><input type="number" step="1" data-k="videoGen.seconds" placeholder="2~30"></div>
    <label>画面比例</label><div><select data-k="videoGen.aspectRatio"><option>16:9</option><option>9:16</option><option>1:1</option></select></div>
    <label>最多参考图</label><div><input type="number" step="1" data-k="videoGen.maxRefImages" placeholder="1~10"></div>
    <label>同时生成数</label><div><input type="number" step="1" data-k="videoGen.maxConcurrent" placeholder="1~3"></div>
    <label>每人冷却(ms)</label><div><input type="number" step="10000" data-k="videoGen.cooldownMs" placeholder="300000 = 5 分钟"></div>
    <label>每人每天上限</label><div><input type="number" step="1" data-k="videoGen.dailyLimitPerUser" placeholder="0 = 不限"></div>
    <label>私聊自然语言</label><div><input type="checkbox" data-k="videoGen.privateNatural"></div>
    <label>群内自然语言</label><div><input type="checkbox" data-k="videoGen.groupNatural"></div>
    <label>视频模型</label><div><input data-k="videoGen.model" placeholder="wan3.0-video"></div>
    <label>备用模型</label><div><input data-k="videoGen.fallbackModel" placeholder="额度不足时回退，空=不回退"></div>
    <label>人设图裁切</label><div><input type="checkbox" data-k="videoGen.personaCrop"></div>
    <label>审核失败重试</label><div><input type="checkbox" data-k="videoGen.retryOnPolicy"></div>
    <label>重试次数</label><div><input type="number" step="1" data-k="videoGen.maxPolicyRetry" placeholder="0~5"></div>
  </div>
</fieldset>

<fieldset><legend>B站视频自动搬运</legend>
  <div class="grid">
    <label>启用</label><div><input type="checkbox" data-k="bilibili.enabled"></div>
    <label>生效群（单独）</label><div><input data-k="bilibili.groupIds" placeholder="逗号分隔；留空=继承群白名单；填 0 = 不搬运"></div>
    <label>需要 @ 机器人</label><div><input type="checkbox" data-k="bilibili.requireAt"></div>
    <label>私聊也自动发</label><div><input type="checkbox" data-k="bilibili.privateEnabled"></div>
    <label>私聊白名单</label><div><input data-k="bilibili.privateAllowList" placeholder="逗号分隔 QQ；留空=私聊不处理 B站"></div>
    <label>私聊候选窗口(ms)</label><div><input type="number" step="60000" data-k="bilibili.privateCacheTtlMs" placeholder="600000 = 10 分钟"></div>
    <label>启用视频分析</label><div><input type="checkbox" data-k="bilibili.analyze.enabled"></div>
    <label>分析-时长上限(秒)</label><div><input type="number" step="60" data-k="bilibili.analyze.maxDurationSec" placeholder="1800 = 30 分钟"></div>
    <label>分析-体积上限(字节)</label><div><input type="number" step="10000000" data-k="bilibili.analyze.maxBytes"></div>
    <label>分析-帧长边(px)</label><div><input type="number" step="64" data-k="bilibili.analyze.maxEdge" placeholder="768；小字视频升 1024"></div>
    <label>分析-冷却(ms)</label><div><input type="number" step="5000" data-k="bilibili.analyze.cooldownMs"></div>
    <label>画质 qn</label><div><input type="number" step="1" data-k="bilibili.quality" placeholder="64=720P，80=1080P"></div>
    <label>大小上限(MB)</label><div><input type="number" step="1" data-k="bilibili.maxSizeMb"></div>
    <label>配对窗口(ms)</label><div><input type="number" step="1000" data-k="bilibili.intentWindowMs" placeholder="60000 = 60 秒内说“下载这个”才发"></div>
    <label>发送冷却(ms)</label><div><input type="number" step="1000" data-k="bilibili.sendCooldownMs" placeholder="60000 = 同群 60 秒内只发 1 个"></div>
    <label>弱意向限本人</label><div><input type="checkbox" data-k="bilibili.intentSameSender"></div>
    <label>下载超时(ms)</label><div><input type="number" step="10000" data-k="bilibili.downloadTimeoutMs" placeholder="600000 = 10 分钟"></div>
  </div>
</fieldset>

<fieldset><legend>会话与功能</legend>
  <div class="grid">
    <label>群白名单</label><div><input data-k="whitelist.groupIds" placeholder="逗号分隔；留空 = 所有群都不回话（会二次确认）"></div>
    <label>上下文条数</label><div><input type="number" step="1" data-k="session.maxContextMessages"></div>
    <label>回复上限(字)</label><div><input type="number" step="100" data-k="session.maxReplyLength"></div>
    <label>超时(ms)</label><div><input type="number" step="1000" data-k="session.replyTimeoutMs"></div>
    <label>拟人化延迟(ms)</label><div class="range2"><input type="number" step="50" data-k="session.replyDelayMs" data-idx="0"> ~
      <input type="number" step="50" data-k="session.replyDelayMs" data-idx="1"></div>
    <label>排队上限</label><div><input type="number" step="1" data-k="session.maxQueue" placeholder="0 = 不限，默认 8"></div>
    <label>上下文预算(tokens)</label><div><input type="number" step="1000" data-k="session.maxContextTokens" placeholder=">100000 注意成本与超时"></div>
    <label>私聊消息数上限</label><div><input type="number" step="1" data-k="session.privateMaxContextMessages" placeholder="0 = 只按 token"></div>
    <label>agent 模型</label><div><input data-k="dsh.model" placeholder="deepseek-flash；改错会导致起不来"></div>
    <label>群内每人独立会话</label><div><input type="checkbox" data-k="session.perUserInGroup"></div>
    <label>审核拒答自动清上下文</label><div><input type="checkbox" data-k="session.autoResetOnRefusal"></div>
    <label>溢出自动重置</label><div><input type="checkbox" data-k="session.autoResetOnContextError"></div>
    <label>生图</label><div><input type="checkbox" data-k="imageGen.enabled"></div>
    <label>视频</label><div><input type="checkbox" data-k="videoGen.enabled"></div>
  </div>
</fieldset>

<fieldset><legend>黑名单与额度告警</legend>
  <div class="grid">
    <label>出站限流/分钟</label><div><input type="number" step="1" data-k="session.outbound.perMinute" placeholder="1~600，需 ≤ 每小时"></div>
    <label>出站限流/小时</label><div><input type="number" step="10" data-k="session.outbound.perHour" placeholder="1~10000"></div>
    <label>出站限流真拦截</label><div><input type="checkbox" data-k="session.outbound.enforce"></div>
    <label>黑名单 QQ</label><div><input data-k="blacklist.userIds" placeholder="逗号分隔；这些人的消息一律忽略"></div>
    <label>黑名单群</label><div><input data-k="blacklist.groupIds" placeholder="逗号分隔"></div>
    <label>低额度告警(USD)</label><div><input type="number" step="0.5" data-k="quotaAlert.thresholdUsd" placeholder="低于该值私聊提醒"></div>
    <label>告警冷却(分钟)</label><div><input type="number" step="10" data-k="quotaAlert.cooldownMinutes"></div>
  </div>
</fieldset>

<div class="row">
  <button class="primary" id="saveRestart">保存并重启（生效）</button>
  <button id="save">仅保存（不生效）</button>
  <button id="restart">仅重启桥接</button>
  <button id="reload">重新读取（放弃未保存）</button>
</div>
<div id="readonly" class="sub"></div>
<div id="toast" class="toast"></div>
<pre id="logs"></pre>

<script>
const API = '/api/qq-panel'
const NL = String.fromCharCode(10)
let fields = {}
let version = null
let initial = {}
let dirty = false
let busy = false
let toastTimer = 0
const el = (k) => document.querySelector('[data-k="'+k+'"]')

const toast = (msg, bad) => {
  const t = document.getElementById('toast')
  t.textContent = msg
  t.className = 'toast show' + (bad ? ' bad' : '')
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => { t.className = 'toast' }, bad ? 12000 : 6000)
}

function setVal(k, v) {
  const rule = fields[k] || ''
  if (rule.startsWith('range')) {
    const arr = Array.isArray(v) ? v : [v, v]
    for (const i of [0, 1]) {
      const part = document.querySelector('[data-k="' + k + '"][data-idx="' + i + '"]')
      if (part) part.value = arr[i] ?? 0
    }
    return
  }
  const e = el(k); if (!e) return
  if (e.type === 'checkbox') e.checked = v === true
  else if (Array.isArray(v)) e.value = v.join(',')
  else e.value = v == null ? '' : v
}
function getVal(k) {
  const rule = fields[k] || ''
  if (rule.startsWith('range')) {
    const a = document.querySelector('[data-k="' + k + '"][data-idx="0"]')
    const b = document.querySelector('[data-k="' + k + '"][data-idx="1"]')
    return [Number(a && a.value !== '' ? a.value : 0), Number(b && b.value !== '' ? b.value : 0)]
  }
  const e = el(k); if (!e) return undefined
  if (e.type === 'checkbox') return e.checked
  if (rule.startsWith('groups')) return e.value        // 逗号分隔文本，交给服务端严格校验（前端绝不 Number()）
  if (rule.startsWith('int') || rule.startsWith('number')) return e.value === '' ? '' : Number(e.value)
  return e.value
}
function snapshot() {
  const o = {}
  for (const k of Object.keys(fields)) o[k] = getVal(k)
  return o
}
function gatherChanged() {
  const patch = {}
  const cur = snapshot()
  for (const k of Object.keys(fields)) {
    if (JSON.stringify(cur[k]) !== JSON.stringify(initial[k])) patch[k] = cur[k]
  }
  return patch
}
let dirtyBound = false
function bindDirty() {
  if (dirtyBound) return            // 只绑一次，避免每次 load 累积监听器
  dirtyBound = true
  for (const k of Object.keys(fields)) {
    const e = el(k); if (!e) continue
    e.addEventListener('input', () => { dirty = true })
    e.addEventListener('change', () => { dirty = true })
  }
}
function setBusy(v) {
  busy = v
  for (const id of ['save', 'saveRestart', 'restart', 'reload']) {
    const b = document.getElementById(id); if (b) b.disabled = v
  }
}

async function load(keepEdits) {
  let r, d
  try {
    r = await fetch(API + '/state', { cache: 'no-store' })
    d = await r.json()
  } catch (err) {
    toast('读取失败：' + err.message, true); return
  }
  if (!d || !d.ok) { toast('读取失败：' + ((d && d.error) || ('HTTP ' + r.status)), true); return }
  const wasDirty = dirty
  fields = d.fields || {}
  version = d.version || null
  if (!keepEdits || !wasDirty) {
    for (const k of Object.keys(fields)) {
      const v = k.split('.').reduce((o, kk) => (o == null ? undefined : o[kk]), d.config)
      setVal(k, v)
    }
    initial = snapshot()
    dirty = false
    bindDirty()
  }
  const st = d.service || {}
  const box = document.getElementById('status')
  box.textContent = ''
  const span = document.createElement('span')
  span.className = 'badge ' + (st.active === 'active' ? 'ok' : 'bad')
  span.textContent = st.active === 'active' ? '运行中' : (st.active || '未知')
  box.appendChild(span)
  box.appendChild(document.createTextNode(
    ' 启动于 ' + (st.since || '?') + ' · /root/qq-dsh-bridge/config.json' + (version ? ' · v' + version.slice(0, 8) : '')
  ))
  const ro = d.readonly || {}
  const roBits = []
  if (ro['deepdark.permissionMode'] === 'danger-full-access') roBits.push('⚠ 深模式权限档：danger-full-access（无沙箱）')
  if (ro['privateAdmin.count']) roBits.push('管理员 ' + ro['privateAdmin.count'] + ' 人')
  if (ro['bilibili.cookieConfigured']) roBits.push('B站登录态：已配置')
  const roBox = document.getElementById('readonly')
  roBox.textContent = ''
  const roSpan = document.createElement('span')
  const risk = ro['dsh.allowRootFallback'] === true
  roSpan.className = risk ? 'ro-warn' : ''
  roSpan.textContent = (risk
    ? '⚠ 降权回退已开启（agent 可能以 root 运行）—— 只读项，要关请改 config.json 的 dsh.allowRootFallback'
    : '降权回退：关闭（正常）· 并发上限 ' + (ro['session.maxConcurrentTurns'] ?? '-') + ' 轮 —— 只读项')
    + (roBits.length ? ' · ' + roBits.join(' · ') : '')
  roBox.appendChild(roSpan)
  document.getElementById('logs').textContent = (d.logs || []).join(NL)
}

async function save(restart) {
  if (busy) return
  const patch = gatherChanged()
  const keys = Object.keys(patch)
  if (!keys.length) { toast('没有改动'); return }
  const body = { patch, expectedVersion: version, restart: restart === true }
  if (keys.indexOf('whitelist.groupIds') >= 0) {
    const next = String(patch['whitelist.groupIds'] || '').trim()
    const prevRaw = initial['whitelist.groupIds']
    const prevCount = Array.isArray(prevRaw) ? prevRaw.length : String(prevRaw || '').split(',').filter(Boolean).length
    if (!next && prevCount > 0) {
      if (!confirm('群白名单将被清空：清空后所有群消息都会被忽略（只响应私聊）。确定？')) return
      body.confirmEmptyWhitelist = true
    }
  }
  setBusy(true)
  try {
    const send = (payload) => fetch(API + '/save', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-qq-panel': '1' },
      body: JSON.stringify(payload),
    })
    let r = await send(body)
    let d = await r.json().catch(() => null)
    if (d && !d.ok && d.needsConfirm === 'emptyWhitelist') {
      if (!confirm(d.error || '确认清空群白名单？')) { setBusy(false); return }
      body.confirmEmptyWhitelist = true
      r = await send(body)
      d = await r.json().catch(() => null)
    }
    if (!d) { toast('保存失败：返回不是 JSON（HTTP ' + r.status + '）', true); return }
    if (!d.ok) { toast('保存失败：' + (d.error || ('HTTP ' + r.status)), true); return }
    const bits = [d.saved ? ('已写入 ' + (d.changed || []).length + ' 项') : '无变化']
    if (d.warnings && d.warnings.length) bits.push('⚠ ' + d.warnings.join('；'))
    if (restart) bits.push(d.restarted ? '桥接已重启并生效' : ('桥接重启失败：' + (d.restartError || '未知')))
    else bits.push('已存盘未重启 → 暂未生效')
    toast(bits.join(' · '), !!d.restartError || !!(d.warnings && d.warnings.length))
    await load(false)
  } catch (err) {
    toast('保存请求失败：' + err.message, true)
  } finally {
    setBusy(false)
  }
}

async function doRestart() {
  if (busy) return
  if (dirty && !confirm('还有未保存的修改，重启桥接不会带上它们。继续？')) return
  setBusy(true)
  try {
    const r = await fetch(API + '/restart', { method: 'POST', headers: { 'x-qq-panel': '1' } })
    const d = await r.json().catch(() => null)
    if (!d) { toast('重启失败：返回不是 JSON（HTTP ' + r.status + '）', true); return }
    toast(d.ok ? ('桥接已重启（' + ((d.service && d.service.active) || '?') + '）') : ('重启失败：' + (d.error || '未知')), !d.ok)
    setTimeout(() => load(true), 1500)
  } catch (err) {
    toast('重启请求失败：' + err.message, true)
  } finally {
    setBusy(false)
  }
}

document.getElementById('save').onclick = () => save(false)
document.getElementById('saveRestart').onclick = () => save(true)
document.getElementById('restart').onclick = doRestart
document.getElementById('reload').onclick = () => {
  if (dirty && !confirm('放弃未保存的修改？')) return
  load(false)
}
load(false)
</script>
</body></html>`
