// Today AI · 纯函数
//
// 这里只放**不碰网络、不碰宿主**的东西，好处是能用 node --test 单独锁住：
//   · canonical 消息 → 文本（增量差分就是靠它）
//   · OpenAI 请求体 → 一条 Today 消息
//   · Set-Cookie 合并、JWT 过期时间
//   · 模型目录（mode.* / model.*）

import { createHash, randomUUID } from "node:crypto"

// ── 模型 ──────────────────────────────────────────────────────────────
//
// ⚠ 不要在这个文件里写死 Today 的档位表。实测（2026-11-03）：web 构建的 mock
//   里是 `mode.fast/balanced/power`，而真账号下发的是
//   `model.deepseek-v4.1-flash / model.minimax-m31-flash / model.glm-5.3`。
//   账号、套餐、地区都会变，所以目录一律**从 `/v1/pricing/status` 现拉**，
//   见 src/catalog.mjs。这里只留一个「未登录时的兜底模型」。

/** 未登录 / 拉不到目录时的唯一兜底：不切档，用账号当前档位 */
export const FALLBACK_MODEL_ID = "today"
export const FALLBACK_MODEL_NAME = "Today AI（账号当前档位）"

// ── canonical 消息 → 文本 ─────────────────────────────────────────────

const ANSWER_PART_TYPES = new Set(["turn", "text", "markdown"])

/** content.text 可能是字符串、字符串数组（流式分段，要首尾相接）或缺失 */
export function textOf(value) {
  if (typeof value === "string") return value
  if (!Array.isArray(value)) return ""
  let out = ""
  for (const s of value) if (typeof s === "string") out += s
  return out
}

/**
 * 一条 canonical 消息的正文 → { answer, thinking }。
 *
 * 结构是 body.parts[]，每项 { messageType, content }：
 *   messageType "turn"  content.text 是**分段数组**，拼接才是全文
 *   content.presentation "thinking"  → 思考过程，不算回答
 *   其余类型（card / tool / task …）一律忽略
 */
export function textOfMessage(message) {
  let answer = ""
  let thinking = ""
  for (const part of message?.body?.parts ?? []) {
    const content = part?.content
    if (!content || typeof content !== "object") continue
    const chunk = textOf(content.text)
    if (!chunk) continue
    if (content.presentation === "thinking") {
      thinking += chunk
      continue
    }
    if (ANSWER_PART_TYPES.has(part?.messageType)) answer += chunk
  }
  return { answer, thinking }
}

/**
 * 增量：新快照相对已发出文本的尾巴。
 *
 * 服务端下发的永远是**整条快照**，不是 delta。正常情况下前缀不变、只变长；
 * 极少数情况（revision 回滚、服务端改写）前缀会变 —— 这时按「已发多少字符
 * 之后就重发」处理，只补尾巴，不重发开头，避免客户端把一段话显示两遍。
 */
export function deltaOf(previous, next) {
  const p = typeof previous === "string" ? previous : ""
  const n = typeof next === "string" ? next : ""
  if (n.length >= p.length && n.startsWith(p)) return { text: n.slice(p.length), total: n }
  if (n.length > p.length) return { text: n.slice(p.length), total: n }
  // 变短：不动。等下一次快照。
  return { text: "", total: p }
}

/** 这条助手消息是不是对我这条用户消息的回复 */
export function isReplyTo(message, clientMessageId) {
  if (!message || !clientMessageId) return false
  if (message.role !== "assistant") return false
  if (message.originClientMessageId === clientMessageId) return true
  const many = message.originClientMessageIds
  return Array.isArray(many) && many.includes(clientMessageId)
}

/** 这条消息收完了没有 */
export function isMessageDone(message) {
  if (!message) return false
  if (message.isFinal === true) return true
  return message.state === "completed" || message.state === "interrupted"
}

// ── OpenAI 请求 → Today 消息 ──────────────────────────────────────────

function contentToText(content) {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  let out = ""
  for (const piece of content) {
    if (typeof piece === "string") {
      out += piece
      continue
    }
    if (piece?.type === "text" && typeof piece.text === "string") out += piece.text
    // 图片/音频不走 Today 的附件通道（需要先 POST /v1/files 拿 fileRef），
    // 直接跳过，别把 base64 塞进正文把 1 MiB 撑爆
  }
  return out
}

/**
 * OpenAI messages → 一条 Today 消息的正文。
 *
 * Today 是一个**会话式 agent**：它自己有历史、有记忆、有工具。把 agent 的
 * 完整对话历史灌进一条消息既超 1 MiB，也会让它的记忆和我们的历史打架。
 * 所以取**最后一条 user 消息**作为输入；它通常已经包含了 agent 拼好的上下文
 * （system prompt + 历史摘要在里面）。
 *
 * 只有拿不到 user 消息时（少见：magpie 的 classify/decide 这类调用）才退化成
 * 把整段对话拍平。
 */
export function promptFromMessages(messages, { maxBytes = 1_000_000 } = {}) {
  const list = Array.isArray(messages) ? messages : []
  let picked = ""
  for (let i = list.length - 1; i >= 0; i--) {
    const m = list[i]
    if (m?.role !== "user") continue
    const t = contentToText(m.content).trim()
    if (t) {
      picked = t
      break
    }
  }
  if (!picked) {
    const flat = []
    for (const m of list) {
      const t = contentToText(m?.content).trim()
      if (t) flat.push(`${m?.role ?? "user"}: ${t}`)
    }
    picked = flat.join("\n\n").trim()
  }
  return truncate(picked, maxBytes)
}

/**
 * OpenAI 的 content 里的图片 → 待上传的附件清单。
 *
 * 支持两种：`data:<mime>;base64,…`（解码后上传）和 `https://…`（先 GET 再上传）。
 * 别的类型（audio/pdf 的 OpenAI 形状）不认，直接忽略 —— 宁可少传，不要 400。
 */
export function attachmentsOf(content, { max = 4 } = {}) {
  const out = []
  if (!Array.isArray(content)) return out
  for (const piece of content) {
    if (out.length >= max) break
    if (piece?.type !== "image_url") continue
    const url = typeof piece.image_url === "string" ? piece.image_url : piece.image_url?.url
    if (typeof url !== "string" || !url) continue
    if (url.startsWith("data:")) {
      const comma = url.indexOf(",")
      if (comma < 0) continue
      const header = url.slice(5, comma)
      if (!header.includes("base64")) continue
      const mimeType = header.split(";")[0] || "image/png"
      if (!mimeType.startsWith("image/")) continue
      out.push({ kind: "data", mimeType, base64: url.slice(comma + 1) })
      continue
    }
    if (/^https?:\/\//i.test(url)) out.push({ kind: "url", url })
  }
  return out
}

/** data URL 的 image/png → 扩展名，上传时文件名要像样 */
export function extensionOf(mimeType) {
  const m = String(mimeType ?? "").toLowerCase()
  if (m.includes("png")) return "png"
  if (m.includes("jpeg") || m.includes("jpg")) return "jpg"
  if (m.includes("webp")) return "webp"
  if (m.includes("gif")) return "gif"
  return "png"
}

/**
 * 一段文本 JSON.stringify 之后占多少字节 —— POST 的 body 是 stringify 出来的，
 * Today 单条 1 MiB 的 schema 上限量的就是这个口径：UTF-8 之外还要算转义
 * （换行、制表、引号、反斜杠 ×2，控制字符和孤立代理项 ×6）。实测 2026-11-28：
 * 950KB 的正文（≈237k token）服务端收下并整条读完，1000KB 起回 400 Invalid request。
 */
export function escapedBytes(text) {
  const s = typeof text === "string" ? text : ""
  let n = 0
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    if (c < 0x20) { n += c === 0x0a || c === 0x09 ? 2 : 6; continue }
    if (c === 0x22 || c === 0x5c) { n += 2; continue }
    if (c < 0x80) { n += 1; continue }
    if (c < 0x800) { n += 2; continue }
    if (c >= 0xd800 && c < 0xdc00) {
      // 星外平面成对出现时 JSON 原样保留，UTF-8 四字节；落单的写成 \udXXX 六字节
      const next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0
      if (next >= 0xdc00 && next < 0xe000) { n += 4; i++; continue }
      n += 6; continue
    }
    if (c >= 0xdc00 && c < 0xe000) { n += 6; continue }
    n += 3
  }
  return n
}

/**
 * 从 begin 向前收，最多再吃 budget 个转义字节，返回停下的下标（码点完整）。
 */
function cutForward(s, begin, budget) {
  let bytes = 0
  let i = begin
  while (i < s.length) {
    const c = s.charCodeAt(i)
    let w, step = 1
    if (c >= 0xd800 && c < 0xdc00 && i + 1 < s.length) {
      const next = s.charCodeAt(i + 1)
      if (next >= 0xdc00 && next < 0xe000) { w = 4; step = 2 }
      else w = 6
    } else if (c < 0x20) w = c === 0x0a || c === 0x09 ? 2 : 6
    else if (c === 0x22 || c === 0x5c) w = 2
    else if (c < 0x80) w = 1
    else if (c < 0x800) w = 2
    else if (c < 0xdc00 || c >= 0xe000) w = 3
    else w = 6
    if (bytes + w > budget) break
    bytes += w
    i += step
  }
  return i
}

/**
 * 从 end 向后收，最多再吃 budget 个转义字节，返回停下的下标（码点完整）。
 */
function cutBackward(s, end, budget) {
  let bytes = 0
  let i = end
  while (i > 0) {
    let start = i - 1
    const c = s.charCodeAt(start)
    if (c >= 0xdc00 && c < 0xe000 && start > 0) {
      const prev = s.charCodeAt(start - 1)
      if (prev >= 0xd800 && prev < 0xdc00) start--
    }
    const u = s.codePointAt(start)
    let w
    if (u < 0x20) w = u === 0x0a || u === 0x09 ? 2 : 6
    else if (u === 0x22 || u === 0x5c) w = 2
    else if (u < 0x80) w = 1
    else if (u < 0x800) w = 2
    else if (u < 0x10000) w = u >= 0xd800 ? 6 : 3
    else w = 4
    if (bytes + w > budget) break
    bytes += w
    i = start
  }
  return i
}

/**
 * 截断：按**转义字节**留头 60% + 尾 40%。
 *
 * 头留着是因为 agent 的 system prompt / 任务说明在前面，尾巴一般是当前这一步
 * 的指令 —— 中间的历史最不值钱。上限跟着 Today 的 schema 走（单条消息 1 MiB），
 * 不是字符数：老的 18 万字符上限把英文上下文压到了 4.5 万 token，只有声明窗口
 * （200k）的四分之一，而上游实测读得下 23 万+（2026-11-28 的捞针测试）。
 */
export function truncate(text, maxBytes) {
  const s = typeof text === "string" ? text : ""
  const limit = Number.isFinite(maxBytes) && maxBytes > 0 ? Math.floor(maxBytes) : 1_000_000
  if (escapedBytes(s) <= limit) return s
  // 省略说明本身也占预算，先留出来；上限比它还小时按比例留，别把头尾算成负数
  const reserve = Math.min(200, Math.floor(limit * 0.2))
  const headBudget = Math.floor((limit - reserve) * 0.6)
  const tailBudget = limit - reserve - headBudget
  const headEnd = cutForward(s, 0, headBudget)
  const tailStart = cutBackward(s, s.length, tailBudget)
  const omitted = s.length - (headEnd + (s.length - tailStart))
  if (omitted <= 0) return s // 切不出正数（几乎不可能）：原样交出去，chat 的 1 MiB 守门员兜底
  return (
    s.slice(0, headEnd) +
    `\n\n…（上下文过长，中间 ${omitted} 字符已省略）…\n\n` +
    s.slice(tailStart)
  )
}

/** 一条 canonical 用户消息的 body（POST /v1/messages 的 body 字段） */
export function bodyForPrompt(prompt) {
  return {
    parts: [{ id: randomUUID(), type: "text", text: String(prompt ?? "") }],
  }
}

/** JSON 字节数，用来守住 1 MiB 上限 */
export function byteLength(value) {
  return Buffer.byteLength(typeof value === "string" ? value : JSON.stringify(value), "utf8")
}

// ── 认证 ──────────────────────────────────────────────────────────────

/** Set-Cookie 数组 → 一个 Cookie 请求头的值（同名取最后一个，服务端说的算） */
export function cookieFromSetCookies(list) {
  const jar = new Map()
  for (const raw of Array.isArray(list) ? list : []) {
    if (typeof raw !== "string") continue
    const first = raw.split(";")[0]
    const eq = first.indexOf("=")
    if (eq <= 0) continue
    const name = first.slice(0, eq).trim()
    const value = first.slice(eq + 1).trim()
    if (!name || /^max-age$/i.test(name)) continue
    if (value === "" || value === "deleted") {
      jar.delete(name)
      continue
    }
    jar.set(name, value)
  }
  return [...jar].map(([k, v]) => `${k}=${v}`).join("; ")
}

/** 已经是一段 Cookie 头的话，原样收；多行/带 "Cookie:" 前缀的都容错 */
export function normalizeCookieInput(raw) {
  let s = String(raw ?? "").trim()
  if (!s) return ""
  // 从抓包工具里粘出来的整段头
  s = s.replace(/^\s*cookie\s*:\s*/i, "")
  s = s.replace(/[\r\n]+/g, "; ")
  const parts = s
    .split(";")
    .map((p) => p.trim())
    .filter((p) => p.includes("="))
  return parts.join("; ")
}

/** JWT 的 exp → 毫秒时间戳；不是 JWT 就 null */
export function jwtExpiryMs(token) {
  const s = String(token ?? "")
  const bits = s.split(".")
  if (bits.length < 2) return null
  try {
    const json = Buffer.from(bits[1].replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8")
    const exp = JSON.parse(json)?.exp
    return typeof exp === "number" ? exp * 1000 : null
  } catch {
    return null
  }
}

/**
 * 设备 id：web 端是 localStorage 里的 `web_<uuid>`，我们按账号种子生成一个
 * 稳定的（同一账号每次启动都一样，服务端不会看到一堆设备）。
 */
export function deviceIdFor(seed) {
  const h = createHash("sha256").update(String(seed ?? "")).digest("hex")
  const uuid = `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`
  return `web_${uuid}`
}

// ── SSE ───────────────────────────────────────────────────────────────

/** OpenAI chat.completion.chunk 的一帧 */
export function chunkFrame({ id, model, created, delta, finishReason = null, usage }) {
  const frame = {
    id,
    object: "chat.completion.chunk",
    created,
    model,
    choices: [{ index: 0, delta: delta ?? {}, finish_reason: finishReason }],
  }
  if (usage) frame.usage = usage
  return `data: ${JSON.stringify(frame)}\n\n`
}

export const SSE_DONE = "data: [DONE]\n\n"

/** 非流式的整条响应 */
export function completionFrame({ id, model, created, text, usage }) {
  return {
    id,
    object: "chat.completion",
    created,
    model,
    choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
    usage,
  }
}

/** 估算 token（上游不给 token 数，只能粗算：英文 4 字符≈1，中文 1.6 字符≈1） */
export function estimateTokens(text) {
  const s = typeof text === "string" ? text : ""
  let cjk = 0
  for (const ch of s) if (ch.codePointAt(0) > 0x2e80) cjk++
  const rest = s.length - cjk
  return Math.ceil(cjk / 1.6 + rest / 4)
}
// ── 静态模型表 ────────────────────────────────────────────────────────

/**
 * 未登录 / 拉目录失败时的兜底表。
 *
 * ⚠ 必须有内容：magpie 的卡片在未登录时也读它，空表显示 "0 models"。
 * 只有一个模型 —— 因为「有哪些档位」只有登录后才知道（见 src/catalog.mjs），
 * 编一个假表比只给一个诚实的兜底更糟。
 */
export function staticModels(npm = "@ai-sdk/openai-compatible") {
  return {
    [FALLBACK_MODEL_ID]: {
      id: FALLBACK_MODEL_ID,
      name: FALLBACK_MODEL_NAME,
      api: { id: FALLBACK_MODEL_ID, url: "https://api.todayai.cn", npm },
      status: "active",
      cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
      limit: { context: 200_000, output: 64_000 },
      modalities: { input: ["text"], output: ["text"] },
      capabilities: {
        temperature: false, // Today 不接受采样参数，档位是账号级的
        reasoning: false,
        toolcall: false, // 工具在 Today 自己那侧运行
        attachment: false,
        input: { text: true, image: false, audio: false, video: false, pdf: false },
        output: { text: true },
      },
    },
  }
}
