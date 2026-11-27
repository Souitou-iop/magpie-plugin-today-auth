# CHANGELOG

## 0.1.6

「模型上下文窗口到底有多大」的实测与修正（DeepSeek V4.1 Flash 捞针测试，2026-11-28）：

- **实测结论**：Today 单条 canonical 消息的 schema 上限 ≈1 MiB，950KB 正文
  （≈23.7 万 token）开头/中间/结尾三个针语全部命中，1000KB 起 `400 Invalid request`。
  **1M token 到不了** —— 1M token ≈ 4MB 文本，是协议上限的四倍，不是模型能力问题。
- **截断口径修正**：提示词截断从「18 万字符」改为「100 万转义字节」（`escapedBytes`，
  把 JSON 转义膨胀也算进预算），头 60% + 尾 40% 不变，切分落在完整码点上。老口径把
  英文上下文压到了 ≈4.5 万 token，只有声明窗口（200k）的四分之一；新口径下真实可用
  上下文 ≈24 万 token，声明值终于对得上现实。models.dev 上底模的窗口都是 1M 级，
  但经 Today 的协议到不了，声明的 200K 保持不变。
- 修复过程暴露并修掉一个边界：上限小于省略说明的预算时，头尾切分算成负数（老测试
  抓住的，红-绿修掉）。
- `npm test` 53 → 57 条。

## 0.1.5

没有代码改动，修的是 issue #1 暴露的「装完找不到 Today」：

- **安装命令修正（#1）**：npm 上没有这个包，README 原来的
  `magpie plugin add magpie-plugin-today-auth` 实测 404（`registry.npmjs.org` 查无此包），
  照着装的人一步就失败，插件页和供应商页自然都看不到。换成实测可用的
  GitHub 地址安装，并注明 npm 名不可用。
- **补「装完之后，Today 在哪里」**：magpie 把未登录的插件供应商放在供应商页的
  **「来自插件」**区，不进主列表；登录成功后才出现卡片。原 README 没写这一步。
- 全新安装 → 来自插件 → 粘贴 Cookie → 登录 → 卡片出现（11 个模型）已在
  magpie 0.1.4984 上端到端实测通过；`npm test` 53 条全绿。

## 0.1.4

把两个「已知局限」变成了功能，其余三条写清为什么留着。

- **会话隔离（默认开）**：一个 magpie session 一条 Today **任务会话**，不再所有 agent 挤进
  账号主会话。实测协议：`target:{type:"new_task",surface:"task_panel"}` 建会话（202 返回
  `conversationId`/`taskId`），之后 `isMainChat:false + conversationId + taskId` 续聊；
  历史与轮询都按这条会话走。⚠ 该形态**不能**带 `isMainChat`，带上就 400。
  实测：同 session 第二轮能答出第一轮记住的内容，另一 session 互不影响。
  代价是 Tasks 里会多出任务记录 → 选项 `isolation:"main"` 可关。
- **图片附件**：`image_url`（data URL / http(s)）先 `POST /v1/files` 上传，再拼
  `parts[].uploadedFile`。实测：必须带 `url / storagePath / downloadUrl / fileRef`，
  缺字段直接 `400 Invalid request`；1×1 PNG 上去后模型答出了颜色。
  限制：每次 ≤4 张、单张 ≤20 MB、只认 `image/*`。
- **插件选项**：`isolation` / `attachments` / `contextWindow`，`magpie plugin options today '{…}'`。
- 仍然不支持：**工具调用**（协议里有 invocation 帧，但 agent 工具 ↔ Today invocation 的
  语义没有实测依据）；**非图片附件**；**上下文 1 MiB 硬限**；**token 数只能估**。

## 0.1.3

- 供应商显示名回到原名 **Today AI**（不再写「今日」）；`registry-entry.json` 与
  `package.json` 的 `magpie.name` 同步。
- README 重写：按「协议映射 → 装 → 登录 → 模型 → 额度 → 边界 → 验证 → 开发」重排，
  去掉过程中的试错叙述，只留可复现的事实。
- 仓库独立成 git 项目（`/Volumes/SanDisk/Projects/magpie-today-plugin`）。

## 0.1.2

真账号跑通之后修的五个问题（每个都是实测出来的，不是推测）：

- **模型测试不通过**：两个原因叠在一起。
  ① 设备没注册就握手，服务端回 `{"type":"error","message":"Device not found or inactive"}` 并 4003 断开 ——
     现在先 `POST /registry/devices`（body 见 `src/http.mjs`），用服务端给的 `device.id` 握手；
  ② 切档用了这个账号没有的 optionId（`mode.power`），服务端回 403，而旧代码把 403 当登录失效
     → 整个请求 401。现在切档失败只记一条警告，对话照常。
- **额度读不到**：真形状是 `status.usage.progress`（已用%）+ `breakdown.items[]`，
  不是 `usage.items[]`。现在主窗口用 `progress`（参与路由），`breakdown.items` 一律 `aside`
  （只展示，否则同一个号被算两遍）。
- **主会话 id 永远为空**：`mainConversationId` 在 `data.messageCapabilities` 下面，不在 `data` 上。
  读错导致轮询兜底全废。
- **档位表不写死**：不同账号下发的是不同 id —— 实测一个 Pro 账号是
  `model.deepseek-v4.1-flash / model.minimax-m31-flash / model.glm-5.3`（倍数 1×/1×/4×），
  没有 `mode.*`。现在目录从 `/v1/pricing/status` 现拉，模型 id 去掉 `model.` 前缀，
  名字带「消耗倍数」；未登录只给一个诚实的兜底模型 `today`。
- **WS 上多发的 `client.status` 帧被服务端拒**（`Invalid input`），而旧代码把单帧 error 当成断流
  → 白退到轮询。现在不发这个帧，且单帧 error 只记日志。
- **SSE 之前先判失败**：第一个事件拿到手才决定 200；登录失效这类还没出字的失败直接回 401，
  而不是 200 + 错误帧。
- **图标换成官方图标**：`Today.app/Contents/Resources/icon.png`（1024×1024，取自 dmg），
  256px 版本以 data URI 同时用于 `auth.icon` 与 `magpie.icon`。

## 0.1.1

修两个登录问题：

- **验证码填了报「授权失败」**：`POST /api/auth/phone-number/verify` 的字段名是
  **`code`**，不是 `otp`。写错时服务端回的是 `VALIDATION_ERROR: [body.code] Invalid
  input`，magpie 只显示「授权失败」，完全看不出原因。
  实测判据（`npm run probe` 的语义探针）：
  `{phoneNumber, code}` → `OTP not found.`（schema 过了）；`{phoneNumber, otp}` →
  `VALIDATION_ERROR`。
- **登录不再跳浏览器**：`authorize()` 返回的 `url` 改为空 —— magpie 只在 `url` 非空时
  才 `open`，所以现在只显示输入框。
- 失败时把服务端原话带回 `error` 并写进 magpie 日志（`service=today`），不再是干巴巴的
  「授权失败」。号码格式不对也直说，不再让人以为是验证码错。
- 校验请求补 `Origin`/`Referer`（better-auth 的 CSRF 检查看这两个）；服务端只回
  body `token` 而不给 Set-Cookie 时，自己拼 `better-auth.session_token=…`。

## 0.1.0

首个版本。Today AI（todayai.cn）作为 magpie 供应商。

- **登录**：手机号验证码（`/api/auth/phone-number/send-otp` → `verify`）；粘贴
  `better-auth.session_token` cookie 或 `POST /api/token` 拿到的 JWT。cookie 方式自动续期。
- **对话**：canonical 消息协议 → OpenAI Chat Completions。`POST /v1/messages` 之后从
  `wss://api.todayai.cn/ws` 收整条快照并按增量吐 SSE；实时通道不可用时退回
  `GET /v1/conversations/messages?after=` 轮询（web 客户端自己的 catch-up 路径）。
- **档位**：`mode.fast` / `mode.balanced` / `mode.power` / `model.deepseek-v4.1-flash` /
  `model.glm-5.3`，按请求的 model 用 `PUT /v1/pricing/model-option` 切档，变了才打。
- **额度**：`GET /v1/pricing/status` 的 `usage.items[]` → 卡片窗口；读不到时退回
  `usage.display`，耗尽时补一条 `used:100` 让这个号沉底。
- **错误**：按 magpie-community ERROR-CODES v1 出口（401 `session_expired`、
  504 `upstream_timeout`、501 `not_implemented` …），流式错误帧带 `status`。
