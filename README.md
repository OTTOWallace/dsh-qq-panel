# dsh-qq-panel

[qq-dsh-bridge](https://github.com/OTTOWallace/qq-dsh-bridge) 的 Web 配置面板 —— 作为 [DSH](https://github.com/deepseek-ai/dsh) Web 的一个插件运行。

在 DSH 侧边栏（「QQ 桥接」）和设置页里直接改桥接的 `config.json`，并一键重启桥接生效。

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
