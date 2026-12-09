# dsh-qq-panel

> **这个面板同样由多个 AI 模型共同完成**：DeepSeek、Claude、GPT、Gemini 交叉设计与评审
> （鉴权、原子写、版本锁、字段语义、危险项取舍都是评审阶段定下来的），主控 agent 实现，人类作者验收。
> 后期加入的 Qwen（阿里 qwen4-max）参与了整体评估，提出"给每个可写字段加 schema 钳制"的思路。

[qq-dsh-bridge](https://github.com/OTTOWallace/qq-dsh-bridge) 的 Web 配置面板 —— 作为 [DSH](https://github.com/deepseek-ai/dsh) Web 的一个插件运行。

在 DSH 侧边栏（「QQ 桥接」）和设置页里直接改桥接的 `config.json`，并一键重启桥接生效。

## 装还是不装？

**这是可选组件。** 桥接本身（[qq-dsh-bridge](https://github.com/OTTOWallace/qq-dsh-bridge)）不依赖它。

| | 装面板 | 不装面板 |
| --- | --- | --- |
| QQ 机器人功能 | 全部可用 | **全部可用** |
| 改配置 | 图形界面，72+ 字段，带校验与二次确认 | 手动编辑 `config.json` + 重启 |
| 白名单清空保护 | 有（二次确认） | 靠你自己小心 |
| 配置版本冲突检测 | 有（SHA-256 乐观锁） | 无 |
| 前置条件 | 需要跑 DSH Web（多一个常驻进程、多一个端口） | 只要桥接本体 |
| 额外风险面 | 多一个 HTTP 路由（已做鉴权 + 限流） | 无 |

**建议**：
- 你会频繁调参、或者不止一个人维护 → 装
- 你只想让它跑起来、配置一次就不动 → **不装更简单**
- 你在低配机器上（内存紧张）→ 不装，DSH Web 本身要占几百 MB

不装面板时，桥接的配置方式就是：`vim /root/qq-dsh-bridge/config.json` → `systemctl restart qq-dsh-bridge`。
`doctor.sh` 会检查"改了没重启"（对比配置内容指纹），不会让你改完忘记生效。

## 与桥接的关系

**单向依赖**：

```
dsh-web（:3081）
 └─ 本插件
      ├─ /api/qq-panel/{state,save,restart,page}
      ├─ 侧边栏「QQ 桥接」+ 设置页分区
      └─ 读写 <bridge>/config.json · systemctl restart · journalctl
                    │
                    ▼  单向
            qq-dsh-bridge（独立 systemd 服务）
```

- 删掉本插件：桥接照常工作，只是没有 GUI
- 停掉桥接：本插件所有操作报错
- 本插件**不在**客户端做任何业务判定，只是配置编辑器的服务端

## 关联清单（换机器/排障时对照）

| 关联项 | 值 | 说明 |
| --- | --- | --- |
| 桥接仓库 | https://github.com/OTTOWallace/qq-dsh-bridge | 本插件操作的对象，独立 systemd 服务 |
| 桥接主程序 | `/root/qq-dsh-bridge/bridge.mjs` | 读 `config.json` 的那一方 |
| 被编辑的配置 | `/root/qq-dsh-bridge/config.json` | **不入库**，模板见桥接仓库的 `config.example.json` |
| systemd 服务 | `qq-dsh-bridge.service` | `/save?restart=true` 会 `systemctl restart` |
| 日志来源 | `journalctl -u qq-dsh-bridge` | `/state` 返回最近 12 条（已脱敏） |
| 生效检查 | 桥接的 `.config-applied-hash` | 桥接启动时写入，`doctor.sh`【6】据此判断改了没重启 |
| QQ 侧 agent 配置 | `/var/lib/qqagent/.dsh/profiles/sdk/cordis.patch.yml` | **不在两个仓库里**，但字段语义与之相关（见桥接仓库 REFERENCES 第六节） |
| 宿主 | `dsh-web.service`（:3081），前面是 `dsh-gate`（:3080） | 本插件运行在 dsh-web 进程内 |
| 路由前缀 | `/api/qq-panel` | 与宿主其它路由并列 |
| 前端入口 | `sidebar.panellist.actions` + `settings.section` | 侧边栏按钮 + 设置页分区 |
| 同 profile 的邻居插件 | `dsh-usage-board` / `dsh-whale-widget` / `dsh-authless` / `dsh-purge-community` | 都在 `/root/.dsh/profiles/web` 的 bundles 里 |

**依赖方向**：本插件 → 桥接（单向）。桥接代码里 `grep -c "qq-panel"` = 0，它完全不知道面板存在。

## 字段与桥接实现的对应关系

面板只是编辑器，语义由桥接决定。改字段前先对一眼桥接侧：

| 面板字段 | 桥接侧读取位置 | 语义陷阱 |
| --- | --- | --- |
| `whitelist.groupIds` | `handleMessage()` 群聊门禁 | 空 = **所有群消息被丢弃**（面板已加二次确认） |
| `bilibili.groupIds` | `biliScopeAllowed()` | 空 = `null` = 继承白名单；填 `0` 同义；要停用请关 `bilibili.enabled` |
| `bilibili.intentWindowMs` | 卡片 × 下载意图窗口 | 0 会让窗口立即过期（等于关掉自动下载） |
| `voice.groupIds` / `privateUserIds` | `voiceConfig()` | 空 = `null` = 全部生效（不是"关闭"） |
| `session.replyDelayMs` | `_sendReply()` | `[0,0]` = 关掉拟人化延迟 |
| `session.maxContextTokens` | `makeSessionId()` | 超过模型真实窗口会退回死锁风险区 |
| `privateAllow.mode` | `handleMessage()` 私聊准入 | `all` = 任何人私聊都能烧 token |
| `dsh.allowRootFallback` | `DshClient.start()` | **只读**：允许无 qqagent 时以 root 跑 agent |

## 功能

- 72 个可编辑字段（语音 / 生图 / 视频 / 会话 / 私聊准入 / B站 / 深模式 / 黑名单 / 额度告警）
- 只读展示高危项：`allowRootFallback`、`deepdark.permissionMode`、管理员人数、B站登录态
- 字段白名单 + 类型校验（string / number / int / range / groups / boolean / enum）
- SHA-256 版本乐观锁：两个标签页同时改 → 后者拿 409 而不是覆盖
- 原子写（临时文件 + fsync + rename）、写前备份、备份轮转 20 份
- 群白名单「非空 → 空」必须二次确认（这个操作会让所有群聊静默哑火）
- 只提交用户真正改动的字段，不把「未配置」固化成 `false/0/[]`
- 拟人化延迟字段用双数字框，服务端自动纠正顺序

## 安全

- 路由入口接 `ctx.connection.requestRejection(req)`（宿主 Host/Origin + 浏览器会话校验）
- 宿主无 `connection` 服务时 **fail-closed**：写操作额外要求 `x-qq-panel: 1` 自定义头（跨站简单请求带不了），且仅回环
- `POST /save` 强制 `Content-Type: application/json`
- 请求体上限 32 KiB（声明长度 + 流式累计双检）
- `/state` 只投影 `EDITABLE` 中的字段，不下发 `bilibili.cookie` 等敏感值
- 日志脱敏：`sk-*`、40 位以上 hex、`token/cookie/authorization=*`、QQ 号
- 用 `ctx.effect()` 绑定路由生命周期，插件热重载不泄漏

## 安装

```bash
# 1) 放到 DSH Web profile 能解析的位置
git clone <this-repo> /root/plugins/dsh-qq-panel

# 2) 让 web profile 依赖它（link: 指向本地目录）
cd /root/.dsh/profiles/web
npm pkg set dependencies.dsh-qq-panel="link:/root/plugins/dsh-qq-panel"
# package.json 的 dsh.profile.bundles 里加入 "dsh-qq-panel"

# 3) 重启 Web 让插件加载
systemctl restart dsh-web
```

`cordis.patch.yml` 会把自己 insert 进 profile 条目列表：

```yaml
- insert:
    - id: qq-panel
      name: 'dsh-qq-panel'
```

`package.json` 的 `dsh.client.platform: web` 声明了浏览器端入口（`lib/client.js`），负责注册侧边栏按钮与设置页分区。

## 路径约定

默认操作 `/root/qq-dsh-bridge/config.json` 和 `qq-dsh-bridge` 服务。改这两处常量即可适配别处：

```js
const BRIDGE_DIR = '/root/qq-dsh-bridge'
const CONFIG = `${BRIDGE_DIR}/config.json`
const SERVICE = 'qq-dsh-bridge'
```

## 自测

```bash
node panel-selftest.mjs
# 38 项：鉴权回环/fail-closed、/state 脱敏、/page 渲染 + 前端脚本可解析、
#        Content-Type、群号严格解析、白名单清空确认、原子写+备份、
#        409 版本冲突、428 缺版本、413 超大 body、range 字段、枚举含冒号…
```

测试会临时改写 `config.json`，结束自动还原。

## 已知约束

- 桥接只在启动时读配置 → 改完必须点「保存并重启（生效）」
- `/state` 不返回完整 config（只给 EDITABLE 投影），新增字段要同时改 `EDITABLE` 与表单
- 前端脚本写在内嵌模板字符串里：**不能出现反引号**，也不能用需要转义的反斜杠
