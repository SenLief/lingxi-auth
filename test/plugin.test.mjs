import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { Duplex, PassThrough } from "node:stream"
import test from "node:test"
import * as entryModule from "../index.mjs"
import {
  browserFetchHeaders,
  extractLingxiCookies,
  mergeSetCookies,
  parseCookieHeader,
} from "../browser.mjs"
import { classifyLingxiError, parseMultiplier } from "../lingxi.mjs"
import { connectWebSocket } from "../ws.mjs"

const { _internal } = entryModule
const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

function createInMemoryPair() {
  const aToB = new PassThrough()
  const bToA = new PassThrough()
  const clientSide = Duplex.from({ writable: aToB, readable: bToA })
  const serverSide = Duplex.from({ writable: bToA, readable: aToB })
  clientSide.setNoDelay = () => {}
  serverSide.setNoDelay = () => {}
  return { clientSide, serverSide }
}

function makeServerFrame(opcode, text) {
  const payload = Buffer.from(text, "utf8")
  if (payload.length < 126) {
    return Buffer.concat([Buffer.from([0x80 | opcode, payload.length]), payload])
  }
  const hdr = Buffer.alloc(4)
  hdr[0] = 0x80 | opcode
  hdr[1] = 126
  hdr.writeUInt16BE(payload.length, 2)
  return Buffer.concat([hdr, payload])
}

function readClientTextFrame(buf) {
  const masked = (buf[1] & 0x80) !== 0
  let len = buf[1] & 0x7f
  let offset = 2
  if (len === 126) {
    len = buf.readUInt16BE(2)
    offset = 4
  }
  const mask = masked ? buf.subarray(offset, offset + 4) : null
  if (masked) offset += 4
  const data = Buffer.from(buf.subarray(offset, offset + len))
  if (mask) {
    for (let i = 0; i < data.length; i++) data[i] ^= mask[i & 3]
  }
  return data.toString("utf8")
}

test("entry module exports only default plugin function and _internal object", () => {
  const fnExports = Object.entries(entryModule).filter(([, v]) => typeof v === "function")
  assert.equal(fnExports.length, 1)
  assert.equal(fnExports[0][0], "default")
  assert.equal(typeof entryModule._internal, "object")
})

test("cookie parsing, Set-Cookie merging, and CDP domain priority", () => {
  const c = parseCookieHeader("Cookie: _ku=1; wps_sid=old_sid; kso_sid=old_kso; nexp=129600")
  assert.equal(c.wps_sid, "old_sid")
  assert.equal(c.kso_sid, "old_kso")

  const merged = mergeSetCookies(c, [
    "wps_sid=new_sid; Path=/; Domain=.kdocs.cn; HttpOnly",
    "nexp=129600; Max-Age=129600; Path=/; Domain=.kdocs.cn",
  ])
  assert.equal(merged.changed, true)
  assert.equal(merged.cookies.wps_sid, "new_sid")
  assert.equal(merged.nexpMaxAge, 129600)

  const fromCdp = extractLingxiCookies([
    { name: "wps_sid", value: "wps_domain_sid", domain: ".wps.cn", path: "/" },
    { name: "wps_sid", value: "kdocs_domain_sid", domain: ".kdocs.cn", path: "/" },
    { name: "kso_sid", value: "kso_123", domain: "account.kdocs.cn", path: "/" },
  ])
  assert.equal(fromCdp.wps_sid, "kdocs_domain_sid")
  assert.equal(fromCdp.kso_sid, "kso_123")
  assert.equal(parseMultiplier("～0.12x"), 0.12)
})

test("WebSocket client upgrades, sends masked user.input, and parses streaming SSE + tool_calls", async () => {
  let receivedPayload = null
  let receivedCookie = ""

  const spawnMockWsConnection = () => {
    const { clientSide, serverSide } = createInMemoryPair()
    let reqBuf = ""
    let upgraded = false

    serverSide.on("data", (chunk) => {
      if (!upgraded) {
        reqBuf += chunk.toString("utf8")
        if (!reqBuf.includes("\r\n\r\n")) return
        upgraded = true
        const keyMatch = /sec-websocket-key:\s*([^\r\n]+)/i.exec(reqBuf)
        const cookieMatch = /cookie:\s*([^\r\n]+)/i.exec(reqBuf)
        receivedCookie = cookieMatch ? cookieMatch[1].trim() : ""
        const accept = createHash("sha1")
          .update((keyMatch?.[1]?.trim() ?? "") + GUID)
          .digest("base64")
        serverSide.write(
          [
            "HTTP/1.1 101 Switching Protocols",
            "Upgrade: websocket",
            "Connection: Upgrade",
            `Sec-WebSocket-Accept: ${accept}`,
            "",
            "",
          ].join("\r\n"),
        )
        return
      }
      if (!receivedPayload) {
        receivedPayload = JSON.parse(readClientTextFrame(chunk))
        const frames = [
          {
            event: "component.content",
            data: { type: "c_reasoning", id: "r1", delta: "先查一下深圳天气…" },
          },
          {
            event: "component.content",
            data: {
              type: "c_text",
              id: "t1",
              delta: '好的，正在调用工具：\n<tool_call>{"name":"get_weather","arguments":{"city":"深圳"}}</tool_call>',
            },
          },
          {
            event: "run.end",
            data: { id: "run_1", group_id: "g_1", credit_consumed: 1 },
          },
        ]
        for (const f of frames) serverSide.write(makeServerFrame(0x1, JSON.stringify(f)))
      }
    })
    queueMicrotask(() => clientSide.emit("connect"))
    return clientSide
  }

  let createdSessions = 0
  const mockFetch = async (url, init) => {
    const u = String(url)
    if (u.endsWith("/api/aioffice/v1/cowork/sessions") && init?.method === "POST") {
      createdSessions++
      return new Response(
        JSON.stringify({ result: "ok", v7code: 0, data: { session_id: `sess_${createdSessions}` } }),
        { status: 200 },
      )
    }
    if (u.endsWith("/p/auth/check")) {
      return new Response(
        JSON.stringify({ result: "ok", userid: 100001, nickname: "Tester", is_plus: true }),
        { status: 200 },
      )
    }
    if (u.endsWith("/api/public/v1/credits/balance")) {
      return new Response(
        JSON.stringify({
          result: "ok",
          v7code: 0,
          data: {
            total_balance: 1800,
            bonus_summary: { total_value: 2000, total_consumed: 200 },
            purchased_summary: { total_value: 0, total_consumed: 0 },
            bonus_credits: [{ balance: 1800, value: 2000, expire_time: "2099-01-01T00:00:00+08:00" }],
          },
        }),
        { status: 200 },
      )
    }
    throw new Error("Unexpected fetch: " + u)
  }

  const plugin = _internal.createPlugin(
    {},
    {},
    {
      fetchImpl: mockFetch,
      wsConnect: (_wsUrl, opts) =>
        connectWebSocket("ws://localhost/ws", {
          ...opts,
          createConnection: spawnMockWsConnection,
        }),
    },
  )

  const cfg = {}
  await plugin.config(cfg)
  assert.ok(cfg.provider["wps-lingxi"].models["plan_pro"])
  assert.ok(cfg.provider["wps-lingxi"].models["qwen4_max"])

  const authObj = {
    type: "oauth",
    access: JSON.stringify({ cookies: { wps_sid: "test_wps_sid", kso_sid: "test_kso" } }),
    refresh: "kso-grant",
    expires: Date.now() + 3600_000,
    uid: "100001",
  }

  const usage = await plugin.auth.usage(async () => authObj)
  assert.equal(usage.plan, "WPS 会员")
  assert.equal(usage.windows[0].amount, 200)
  assert.equal(usage.windows[0].limit, 2000)

  const loader = await plugin.auth.loader(async () => authObj)
  const res = await loader.fetch(`${_internal.BASE_URL}/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: "wps-lingxi/qwen4_max",
      reasoning_effort: "high",
      stream: true,
      tools: [
        {
          type: "function",
          function: {
            name: "get_weather",
            description: "Query weather",
            parameters: { type: "object", properties: { city: { type: "string" } } },
          },
        },
      ],
      messages: [{ role: "user", content: "今天深圳的天气如何" }],
    }),
  })

  assert.equal(res.status, 200)
  const sseText = await res.text()
  assert.ok(receivedCookie.includes("wps_sid=test_wps_sid"))
  assert.equal(receivedPayload.event, "user.input")
  assert.equal(receivedPayload.data.agent_input.expect_model, "qwen4_max")
  assert.equal(receivedPayload.data.agent_input.reasoning_effort, "high")
  assert.ok(sseText.includes('"reasoning_content":"先查一下深圳天气…"'))
  assert.ok(sseText.includes('"name":"get_weather"'))
  assert.ok(sseText.includes('"finish_reason":"tool_calls"'))
  assert.ok(sseText.includes("data: [DONE]"))
})

test("auth.checkin claims available daily task and reports done when already claimed", async () => {
  let claimed = false
  const mockFetch = async (url, init) => {
    const u = String(url)
    if (u.endsWith("/api/public/v1/tasks") && (!init?.method || init.method === "GET")) {
      return new Response(
        JSON.stringify({
          result: "ok",
          v7code: 0,
          data: {
            tasks: [
              {
                task_key: "daily_check_in",
                type: "daily",
                title: "每日签到",
                reward_amount: 100,
                status: claimed ? "claimed" : "claimable",
                extra: {
                  today_day: 2,
                  today_reward: 100,
                  consecutive_days: claimed ? 2 : 1,
                  check_in_days: [
                    { day: 1, date: "2026-12-02", reward: 100, status: "claimed" },
                    { day: 2, date: "2026-12-03", reward: 100, status: claimed ? "claimed" : "available" },
                  ],
                },
              },
            ],
          },
        }),
        { status: 200 },
      )
    }
    if (u.endsWith("/api/public/v1/tasks/daily_check_in/claim") && init?.method === "POST") {
      claimed = true
      return new Response(
        JSON.stringify({
          result: "ok",
          v7code: 0,
          data: {
            extra: {
              today_day: 2,
              today_reward: 100,
              consecutive_days: 2,
            },
            total_claimed_credits: 3200,
          },
        }),
        { status: 200 },
      )
    }
    throw new Error("Unexpected fetch: " + u)
  }

  const plugin = _internal.createPlugin({}, {}, { fetchImpl: mockFetch })
  const authObj = {
    type: "oauth",
    access: JSON.stringify({ cookies: { wps_sid: "test_wps_sid" } }),
    refresh: "kso-grant",
    expires: Date.now() + 3600_000,
    uid: "100001",
  }

  const first = await plugin.auth.checkin(async () => authObj)
  assert.equal(first.outcome, "claimed")
  assert.equal(first.credit, 100)
  assert.equal(first.streak, 2)

  const second = await plugin.auth.checkin(async () => authObj)
  assert.equal(second.outcome, "done")
  assert.equal(second.credit, 100)
  assert.equal(second.streak, 2)
})

test("reuses session by message prefix without convId, deletes auto-title sessions, and supports includeSystemPrompt=false", async () => {
  const sentTexts = []
  const deletedSessions = []
  let createdCount = 0

  const mockFetch = async (url, init) => {
    const u = String(url)
    if (u.endsWith("/api/aioffice/v1/cowork/sessions") && init?.method === "POST") {
      createdCount++
      return new Response(
        JSON.stringify({ result: "ok", v7code: 0, data: { session_id: `sess_${createdCount}` } }),
        { status: 200 },
      )
    }
    if (u.includes("/api/aioffice/v1/sessions/") && init?.method === "DELETE") {
      deletedSessions.push(u.split("/").pop())
      return new Response(JSON.stringify({ result: "ok" }), { status: 200 })
    }
    throw new Error("Unexpected fetch: " + u)
  }

  const spawnMockWs = () => {
    const { clientSide, serverSide } = createInMemoryPair()
    let reqBuf = ""
    let upgraded = false
    serverSide.on("data", (chunk) => {
      if (!upgraded) {
        reqBuf += chunk.toString("utf8")
        if (!reqBuf.includes("\r\n\r\n")) return
        upgraded = true
        const keyMatch = /sec-websocket-key:\s*([^\r\n]+)/i.exec(reqBuf)
        const accept = createHash("sha1")
          .update((keyMatch?.[1]?.trim() ?? "") + GUID)
          .digest("base64")
        serverSide.write(
          [
            "HTTP/1.1 101 Switching Protocols",
            "Upgrade: websocket",
            "Connection: Upgrade",
            `Sec-WebSocket-Accept: ${accept}`,
            "",
            "",
          ].join("\r\n"),
        )
        return
      }
      if ((chunk[0] & 0x0f) !== 0x1) return
      const p = JSON.parse(readClientTextFrame(chunk))
      sentTexts.push(p.data.agent_input.text)
      serverSide.write(
        makeServerFrame(0x1, JSON.stringify({ event: "component.content", data: { type: "c_text", id: "t1", delta: "收到" } })),
      )
      serverSide.write(makeServerFrame(0x1, JSON.stringify({ event: "run.end", data: { id: "r1" } })))
    })
    queueMicrotask(() => clientSide.emit("connect"))
    return clientSide
  }

  const plugin = _internal.createPlugin(
    {
      magpie: {
        options: (id) =>
          id === "wps-lingxi"
            ? { hide_system_prompt: true, auto_delete_helper: true, delete_after_reply: false }
            : {},
      },
    },
    {},
    {
      fetchImpl: mockFetch,
      wsConnect: (_wsUrl, opts) =>
        connectWebSocket("ws://localhost/ws", { ...opts, createConnection: spawnMockWs }),
    },
  )

  const authObj = {
    type: "oauth",
    access: JSON.stringify({ cookies: { wps_sid: "test_wps_sid" } }),
    refresh: "kso-grant",
    expires: Date.now() + 3600_000,
    uid: "100001",
  }
  const loader = await plugin.auth.loader(async () => authObj)

  // Turn 1 (no conversation header, with client system prompt)
  const r1 = await loader.fetch(`${_internal.BASE_URL}/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: "plan_pro",
      messages: [
        { role: "system", content: "Kelivo internal system prompt" },
        { role: "user", content: "你好" },
      ],
    }),
  })
  assert.equal(r1.status, 200)
  assert.equal(createdCount, 1)
  assert.equal(sentTexts[0], "你好")

  // Real Kelivo auto-title prompt with long <content> block -> should be deleted automatically
  const longContent = "x".repeat(5000)
  const rTitle = await loader.fetch(`${_internal.BASE_URL}/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: "plan_pro",
      messages: [
        {
          role: "user",
          content:
            "I will give you some dialogue content in the `<content>` block.\n" +
            "You need to summarize the conversation between user and assistant into a short title.\n" +
            `<content>\nUser: 你好\nAssistant: ${longContent}\n</content>`,
        },
      ],
    }),
  })
  assert.equal(rTitle.status, 200)
  assert.equal(createdCount, 2)
  assert.deepEqual(deletedSessions, ["sess_2"])

  // Turn 2 (still no conversation header) -> should reuse sess_1 by message prefix!
  const r2 = await loader.fetch(`${_internal.BASE_URL}/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: "plan_pro",
      messages: [
        { role: "system", content: "Kelivo internal system prompt" },
        { role: "user", content: "你好" },
        { role: "assistant", content: "收到" },
        { role: "user", content: "继续聊" },
      ],
    }),
  })
  assert.equal(r2.status, 200)
  assert.equal(createdCount, 2)
  assert.equal(sentTexts[2], "继续聊")
})

test("browserFetchHeaders derives Sec-Ch-Ua from wpsua and classifyLingxiError handles ban/rate-limit/audit", () => {
  const wpsua = Buffer.from("WPSUA/1.0 (web-kdocs:Chrome_142.0.0.0; mac:OS X) Chrome/142.0.0.0").toString("base64")
  const hdrs = browserFetchHeaders({ wpsua }, { sameOrigin: true, platform: "darwin" })
  assert.ok(hdrs["User-Agent"].includes("Chrome/142.0.0.0"))
  assert.ok(hdrs["Sec-Ch-Ua"].includes('v="142"'))
  assert.equal(hdrs["Sec-Ch-Ua-Platform"], '"macOS"')
  assert.equal(hdrs["Sec-Fetch-Site"], "same-origin")

  const banned = classifyLingxiError({ result: "PrivilegeInsufficient", msg: "账号AI功能暂时被封禁" })
  assert.equal(banned.status, 403)
  assert.equal(banned.code, "lingxi_account_banned")

  const abnormal = classifyLingxiError({ result: "account_login_abnormal" })
  assert.equal(abnormal.status, 401)
  assert.equal(abnormal.signIn, "expired")

  const limited = classifyLingxiError({ result: "RateLimiter", msg: "当前等待用户较多" })
  assert.equal(limited.status, 429)
  assert.equal(limited.retryAfter, 30)

  const audit = classifyLingxiError({ result: "AuditFailed" })
  assert.equal(audit.status, 400)
  assert.equal(audit.code, "content_filter")
})
