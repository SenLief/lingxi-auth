// Prompt formatting and <tool_call> parser bridging OpenAI Chat Completions
// requests to WPS Lingxi's user.input text message.
//
// Two modes:
// 1. Agent / Tool mode (when body.tools is non-empty and tool_choice !== "none"):
//    Serializes system instructions, tool JSON Schemas, and conversation history,
//    instructing the model to emit <tool_call>{"name":"...","arguments":{...}}</tool_call>
//    blocks that are parsed back into OpenAI tool_calls.
// 2. Native Chat mode (when no client tools are attached):
//    Preserves Lingxi's native web search & assistant capabilities. When reusing
//    an active Lingxi session whose earlier turns were already sent, sends only
//    the newly appended user turn(s).

const OPEN = "<tool_call>"
const CLOSE = "</tool_call>"

export function partText(content) {
  if (content == null) return ""
  if (typeof content === "string") return content
  if (!Array.isArray(content)) {
    return typeof content === "object" ? JSON.stringify(content) : String(content)
  }
  return content
    .map((p) => {
      if (typeof p === "string") return p
      if (p?.type === "text" || p?.type === "input_text") return p.text ?? ""
      if (p?.type === "image_url" || p?.type === "input_image" || p?.type === "image") {
        return "[图片附件]"
      }
      if (p?.type === "file" || p?.type === "input_file") {
        return "[文件附件]"
      }
      return p?.text ?? ""
    })
    .join("")
}

function toolLine(t) {
  const f = t?.function ?? t
  if (!f?.name) return null
  const desc = String(f.description ?? "").trim()
  const params = f.parameters ? JSON.stringify(f.parameters) : "{}"
  return `## ${f.name}\n${desc ? desc + "\n" : ""}Arguments (JSON Schema): ${params}`
}

function callText(c) {
  const f = c?.function ?? c
  let args = f?.arguments ?? {}
  if (typeof args === "string") {
    try {
      args = JSON.parse(args || "{}")
    } catch {}
  }
  return OPEN + JSON.stringify({ name: f?.name, arguments: args }) + CLOSE
}

function toolChoiceRule(body, names) {
  const c = body?.tool_choice
  if (c === "none") return { off: true }
  if (c === "required") return { must: true }
  const name = c?.function?.name ?? c?.name
  if (name && names.includes(name)) return { must: true, only: name }
  return {}
}

function formatAgentTurns(msgs, names) {
  const turns = []
  for (const m of msgs) {
    if (!m || m.role === "system" || m.role === "developer") continue
    if (m.role === "user") {
      turns.push("[user]\n" + partText(m.content))
    } else if (m.role === "assistant") {
      const parts = []
      const text = partText(m.content)
      if (text.trim()) parts.push(text)
      for (const c of m.tool_calls ?? []) parts.push(callText(c))
      if (parts.length) turns.push("[assistant]\n" + parts.join("\n"))
    } else if (m.role === "tool" || m.role === "function") {
      const n = m.name ?? names.get(m.tool_call_id)
      turns.push(`[tool result${n ? " of " + n : ""}]\n` + partText(m.content))
    }
  }
  return turns
}

export function hasActiveTools(body) {
  const tools = Array.isArray(body?.tools) ? body.tools : []
  if (!tools.length) return false
  return body?.tool_choice !== "none"
}

// Heuristic to detect one-off client background helper requests (such as
// auto-generating a conversation title in Kelivo / Cherry Studio / Chatbox)
// so temporary sessions created for them can be cleaned up automatically.
export function isEphemeralHelperRequest(body) {
  if (hasActiveTools(body)) return false
  const messages = Array.isArray(body?.messages) ? body.messages : []
  if (messages.length === 0 || messages.length > 3) return false
  // Only inspect the instruction head (first 1200 chars) so a long quoted
  // <content>...</content> assistant reply doesn't defeat the check.
  const head = messages
    .map((m) => partText(m?.content))
    .join("\n")
    .slice(0, 1200)
  return /(?:生成|总结|起|提炼|概括|归纳).{0,40}(?:简短|简洁|简明|对话|会话|聊天)?标题|(?:generate|create|write|summarize|give).{0,80}(?:short|concise|brief|chat|conversation)?\s*title/i.test(
    head,
  )
}

// Build prompt text for Lingxi user.input.
// If reusedCount > 0 (same Lingxi session), only messages from reusedCount
// onward are sent so Lingxi uses its own server-side history.
export function buildInputText(body, { reusedCount = 0, includeSystemPrompt = true } = {}) {
  const messages = Array.isArray(body?.messages) ? body.messages : []
  const tools = (Array.isArray(body?.tools) ? body.tools : [])
    .map((t) => ({ line: toolLine(t), name: (t?.function ?? t)?.name }))
    .filter((t) => t.line)
  const ch = toolChoiceRule(body ?? {}, tools.map((t) => t.name))
  const useTools = tools.length > 0 && !ch.off

  // Pure native chat mode (no client tools)
  if (!useTools) {
    const slice = reusedCount > 0 && reusedCount < messages.length ? messages.slice(reusedCount) : messages
    const system =
      includeSystemPrompt && reusedCount === 0
        ? slice
            .filter((m) => m?.role === "system" || m?.role === "developer")
            .map((m) => partText(m.content).trim())
            .filter(Boolean)
        : []
    const dialogue = slice.filter((m) => m && m.role !== "system" && m.role !== "developer")

    const jsonHint =
      body?.response_format?.type === "json_object" || body?.response_format?.type === "json_schema"
        ? "\n\n请仅输出合法的 JSON 对象，不要包含额外解释或 Markdown 代码块。" +
          (body.response_format.json_schema?.schema
            ? " JSON Schema: " + JSON.stringify(body.response_format.json_schema.schema)
            : "")
        : ""

    // Single user turn (most common in 1st turn or incremental reused session)
    if (dialogue.length === 1 && dialogue[0].role === "user") {
      const userMsg = partText(dialogue[0].content)
      if (!system.length) return userMsg + jsonHint
      return `${system.join("\n\n")}\n\n${userMsg}${jsonHint}`
    }

    // Multi-turn history on a fresh session
    const parts = []
    if (system.length) parts.push("# 系统指令\n\n" + system.join("\n\n"))
    const turns = dialogue.map((m) => {
      if (m.role === "assistant") return `[assistant]\n${partText(m.content)}`
      if (m.role === "tool" || m.role === "function") return `[tool]\n${partText(m.content)}`
      return `[user]\n${partText(m.content)}`
    })
    if (turns.length === 1) {
      parts.push(partText(dialogue[0].content))
    } else if (turns.length > 1) {
      parts.push("# 历史对话\n\n" + turns.slice(0, -1).join("\n\n"))
      parts.push("# 当前请求\n\n" + partText(dialogue[dialogue.length - 1].content))
    }
    if (jsonHint) parts.push(jsonHint.trim())
    return parts.join("\n\n")
  }

  // Agent / Tool mode (Claude Code, Codex, OpenCode, etc.)
  const names = new Map()
  for (const m of messages) {
    if (m?.role === "assistant") {
      for (const c of m.tool_calls ?? []) names.set(c.id, c.function?.name)
    }
  }

  // Incremental follow-up inside the same Lingxi session (avoids creating a new
  // session and re-uploading the entire system prompt + tool catalog each turn)
  if (reusedCount > 0 && reusedCount < messages.length) {
    const deltaTurns = formatAgentTurns(messages.slice(reusedCount), names)
    const tail = []
    if (ch.only) tail.push(`You must call the tool ${ch.only} now.`)
    else if (ch.must) tail.push("You must call at least one tool now.")
    tail.push(
      `Continue based on the new turn(s) above. When an action is needed, reply with ${OPEN}{"name": "<tool>", "arguments": {...}}${CLOSE} and nothing after them; otherwise answer in plain text with no ${OPEN} block.`,
    )
    return [...deltaTurns, tail.join(" ")].join("\n\n")
  }

  const out = []
  out.push(
    "You are the language model behind a client application. You cannot run anything in your own cloud workspace and must not use your own sandbox files or computer tools: you only write text and invoke the caller's tools below.",
  )
  out.push(
    `When an action is needed, reply with one or more blocks of exactly\n${OPEN}{"name": "<tool>", "arguments": {...}}${CLOSE}\nand nothing after them. The caller runs them locally and sends you the results in the next message. When no action is needed, answer in plain text with no ${OPEN} block.`,
  )
  if (ch.only) out.push(`You must call the tool ${ch.only} now.`)
  else if (ch.must) out.push("You must call at least one tool now.")

  const system = messages
    .filter((m) => m?.role === "system" || m?.role === "developer")
    .map((m) => partText(m.content).trim())
    .filter(Boolean)
  if (system.length) out.push("# Instructions from the client\n\n" + system.join("\n\n"))
  out.push("# Tools\n\n" + tools.map((t) => t.line).join("\n\n"))

  if (body?.response_format?.type === "json_object" || body?.response_format?.type === "json_schema") {
    const schema = body.response_format.json_schema?.schema
    out.push(
      "Answer with one JSON value and nothing else." +
        (schema ? " It must match this JSON Schema: " + JSON.stringify(schema) : ""),
    )
  }

  out.push("# Conversation so far\n\n" + formatAgentTurns(messages, names).join("\n\n"))
  out.push("Write the next [assistant] turn now, without the [assistant] label.")
  return out.join("\n\n")
}

// Fingerprint messages to verify whether a multi-turn request extends an existing session
export function messagePrefixDigest(messages) {
  return (messages ?? []).map((m) => {
    const calls = Array.isArray(m?.tool_calls)
      ? m.tool_calls.map((c) => c?.function?.name ?? "").join(",")
      : ""
    return `${m?.role}:${calls}:${partText(m?.content).slice(0, 120)}`
  })
}

const JSON_KEY = '{"tool_calls"'
const JSON_AT = /(^|\n)[ \t]*\{\s*"tool_calls"\s*:/g

const inCode = (text, at) => (text.slice(0, at).match(/```/g)?.length ?? 0) % 2 === 1

function jsonStarts(text) {
  const out = []
  for (const m of text.matchAll(JSON_AT)) {
    const at = text.indexOf("{", m.index)
    if (!inCode(text, at)) out.push(at)
  }
  return out
}

function jsonEnd(v) {
  let depth = 0
  let str = false
  for (let k = 0; k < v.length; k++) {
    const c = v[k]
    if (str) {
      if (c === "\\") k++
      else if (c === '"') str = false
    } else if (c === '"') str = true
    else if (c === "{" || c === "[") depth++
    else if (c === "}" || c === "]") {
      if (--depth === 0) return k + 1
    }
  }
  return -1
}

function jsonCalls(v) {
  let f
  try {
    f = JSON.parse(v)
  } catch {
    return null
  }
  const list = f?.tool_calls
  if (!Array.isArray(list) || !list.length) return null
  const calls = []
  for (const e of list) {
    const fn = e?.function ?? e
    let args = fn?.arguments ?? {}
    if (typeof args === "string") {
      try {
        args = JSON.parse(args)
      } catch {
        return null
      }
    }
    const name = String(fn?.name ?? "").trim()
    if (!name || !args || typeof args !== "object" || Array.isArray(args)) return null
    calls.push({ name, arguments: JSON.stringify(args) })
  }
  return calls
}

export function heldFrom(text) {
  let at = text.indexOf(OPEN)
  const j = jsonStarts(text)[0]
  if (j !== undefined && (at < 0 || j < at)) at = text.lastIndexOf("\n", j) + 1
  if (at >= 0) return at
  const nl = text.lastIndexOf("\n")
  const line = text.slice(nl + 1)
  const bare = line.replace(/\s+/g, "")
  if (bare && JSON_KEY.startsWith(bare) && !inCode(text, nl + 1)) return nl + 1
  for (let n = Math.min(OPEN.length - 1, text.length); n > 0; n--) {
    if (OPEN.startsWith(text.slice(-n))) return text.length - n
  }
  return text.length
}

function parseCall(raw) {
  const s = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim()
  let v
  try {
    v = JSON.parse(s)
  } catch {
    return null
  }
  if (Array.isArray(v)) v = v[0]
  const name = v?.name ?? v?.function?.name ?? v?.tool
  if (typeof name !== "string" || !name) return null
  let args = v.arguments ?? v.parameters ?? v.input ?? v.args ?? v.function?.arguments ?? {}
  if (typeof args === "string") {
    try {
      args = JSON.parse(args)
    } catch {}
  }
  return { name, arguments: typeof args === "string" ? args : JSON.stringify(args ?? {}) }
}

export function parseReply(
  text,
  { parseTools = true, newId = () => "call_" + Math.random().toString(36).slice(2, 14) } = {},
) {
  if (!parseTools) return { text, calls: [], raw: text }
  const calls = []
  const lifted = []
  let rest = ""
  let i = 0
  while (i < text.length) {
    const at = text.indexOf(OPEN, i)
    if (at < 0) {
      rest += text.slice(i)
      break
    }
    rest += text.slice(i, at)
    const end = text.indexOf(CLOSE, at + OPEN.length)
    const raw = text.slice(at + OPEN.length, end < 0 ? text.length : end)
    const call = parseCall(raw)
    if (call) calls.push({ id: newId(), type: "function", function: call })
    else rest += text.slice(at, end < 0 ? text.length : end + CLOSE.length)
    i = end < 0 ? text.length : end + CLOSE.length
  }
  for (const at of jsonStarts(rest).reverse()) {
    const end = jsonEnd(rest.slice(at))
    const got = end < 0 ? null : jsonCalls(rest.slice(at, at + end))
    if (!got) continue
    lifted.unshift(...got)
    rest = rest.slice(0, at) + rest.slice(at + end)
  }
  for (const c of lifted) calls.push({ id: newId(), type: "function", function: c })
  const cleaned = calls.length ? rest.replace(/```[a-z]*\s*```/gi, "") : rest
  return { text: calls.length ? cleaned.trim() : rest, calls, raw: rest }
}
