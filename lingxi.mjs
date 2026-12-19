// WPS Lingxi HTTP & WebSocket client (lingxi.kdocs.cn).
import { browserFetchHeaders, resolveUserAgent, serializeCookies } from "./browser.mjs"
import { connectWebSocket, UpgradeError } from "./ws.mjs"

export const LINGXI_ORIGIN = "https://lingxi.kdocs.cn"
export const ACCOUNT_KDOCS_ORIGIN = "https://account.kdocs.cn"

export class LingxiError extends Error {
  constructor(message, { status = 502, code = "lingxi_error", signIn, retryAfter } = {}) {
    super(message)
    this.name = "LingxiError"
    this.status = status
    this.code = code
    if (signIn) this.signIn = signIn
    if (retryAfter) this.retryAfter = retryAfter
  }
}

// Built-in fallback catalog matching /api/aioffice/v1/sessions/plans
export const DEFAULT_CATALOG = {
  plan_pro: {
    name: "灵犀 Pro 模式",
    context: 1048576,
    output: 131072,
    reasoning: true,
    efforts: [],
    tag: "日常推荐",
  },
  plan_max: {
    name: "灵犀 Max 模式",
    context: 1048576,
    output: 131072,
    reasoning: true,
    efforts: [],
    tag: "复杂任务",
  },
  auto: {
    name: "灵犀 自动路由",
    context: 1048576,
    output: 131072,
    reasoning: true,
    efforts: [],
  },
  "qwen4_max": {
    name: "Qwen4-Max",
    context: 1000000,
    output: 262144,
    rate: 0.65,
    reasoning: true,
    efforts: ["low", "high", "max"],
    tag: "NEW",
  },
  "GLM-5.4": {
    name: "GLM-5.4",
    context: 1048576,
    output: 131072,
    rate: 0.75,
    reasoning: true,
    efforts: ["low", "high", "max"],
    tag: "NEW",
  },
  "deepseek-v4-pro-0813": {
    name: "DeepSeek V4 Pro",
    context: 1048576,
    output: 393216,
    rate: 0.4,
    reasoning: true,
    efforts: ["low", "high", "max"],
  },
  "deepseek-v4.1-flash": {
    name: "DeepSeek V4.1 Flash",
    context: 1048576,
    output: 393216,
    rate: 0.12,
    reasoning: true,
    efforts: ["low", "high", "max"],
  },
  "kimi-k3.1-pro": {
    name: "Kimi-K3.1 Pro",
    context: 1048576,
    output: 1048576,
    rate: 1.1,
    reasoning: true,
    efforts: ["low", "high", "max"],
  },
  "kimi-k3": {
    name: "Kimi-K3",
    context: 1048576,
    output: 1048576,
    rate: 1.6,
    reasoning: true,
    efforts: ["low", "high", "max"],
  },
  "qwen3.8_flash": {
    name: "Qwen3.8-Flash",
    context: 1048576,
    output: 131072,
    rate: 0.08,
    reasoning: true,
    efforts: ["low", "high", "max"],
  },
  "GLM-5.3": {
    name: "GLM-5.3",
    context: 1048576,
    output: 131072,
    rate: 0.75,
    reasoning: true,
    efforts: ["low", "high", "max"],
  },
  "GLM-5.3-Flash": {
    name: "GLM-5.3-Flash",
    context: 1048576,
    output: 131072,
    rate: 0.11,
    reasoning: true,
    efforts: ["low", "high", "max"],
  },
  "minimax_m3": {
    name: "MiniMax-M3",
    context: 1048576,
    output: 524288,
    rate: 0.2,
    reasoning: true,
    efforts: [],
  },
  "mimo-v2.6-pro": {
    name: "Xiaomi MiMo-V2.6 Pro",
    context: 1048576,
    output: 131072,
    rate: 0.1,
    reasoning: true,
    efforts: [],
  },
  "doubao_seed_2_1_pro_260628": {
    name: "Doubao-Seed-2.1 Pro",
    context: 262144,
    output: 262144,
    rate: 0.5,
    reasoning: true,
    efforts: ["low", "high", "max"],
  },
  "hy4": {
    name: "Hy4",
    context: 1048576,
    output: 65536,
    rate: 0.4,
    reasoning: true,
    efforts: [],
    tag: "NEW",
  },
  "hy4-flash": {
    name: "Hy4-Flash",
    context: 1048576,
    output: 65536,
    rate: 0.04,
    reasoning: false,
    efforts: [],
    tag: "NEW",
  },
}

export function parseMultiplier(raw) {
  const m = /(\d+(?:\.\d+)?)\s*x/i.exec(String(raw ?? ""))
  const n = m ? Number(m[1]) : 0
  return Number.isFinite(n) && n > 0 ? n : 0
}

export function toMagpieModels(catalog = DEFAULT_CATALOG) {
  const out = {}
  for (const [id, item] of Object.entries(catalog)) {
    const efforts = Array.isArray(item.efforts) ? item.efforts : []
    const variants = efforts.length
      ? Object.fromEntries(efforts.map((e) => [e, { reasoningEffort: e }]))
      : undefined
    out[id] = {
      id,
      name: item.name || id,
      limit: {
        context: item.context || 1048576,
        output: item.output || 131072,
      },
      tool_call: true,
      reasoning: item.reasoning !== false,
      attachment: false,
      modalities: { input: ["text"], output: ["text"] },
      ...(item.rate > 0 ? { rate: item.rate } : {}),
      ...(item.tag ? { tag: String(item.tag).slice(0, 16) } : {}),
      ...(variants ? { variants } : {}),
    }
  }
  return out
}

function isAuthErrorPayload(status, data) {
  if (status === 401) return true
  const code = String(data?.result ?? data?.code ?? "").toLowerCase()
  const msg = String(data?.msg ?? data?.message ?? data?.hint ?? "").toLowerCase()
  return (
    code.includes("unlogin") ||
    code.includes("notlogin") ||
    code.includes("unauthorized") ||
    code.includes("user_not_login") ||
    code.includes("invalid_session") ||
    code === "account_login_abnormal" ||
    msg.includes("未登录") ||
    msg.includes("登录已过期") ||
    msg.includes("登录异常") ||
    msg.includes("请先登录")
  )
}

// Classify Lingxi business / risk-control / ban / rate-limit errors so Magpie
// handles backoff or stops retrying instead of hammering restricted accounts.
export function classifyLingxiError(data, fallbackStatus = 502, fallbackMsg = "灵犀执行出错") {
  const rawCode = String(data?.result ?? data?.code ?? "").trim()
  const codeLower = rawCode.toLowerCase()
  const msg = String(data?.message ?? data?.msg ?? data?.hint ?? (rawCode || fallbackMsg)).trim()

  if (isAuthErrorPayload(fallbackStatus, data)) {
    return new LingxiError(
      codeLower === "account_login_abnormal"
        ? "WPS 灵犀账号登录异常，请退出后重新登录。"
        : "WPS 灵犀登录状态已失效，请重新登录。",
      { status: 401, code: "lingxi_auth_expired", signIn: "expired" },
    )
  }
  if (rawCode === "PrivilegeInsufficient" || /封禁|冻结|禁止使用/.test(msg)) {
    return new LingxiError(`WPS 灵犀账号 AI 功能受限/被封禁：${msg}`, {
      status: 403,
      code: "lingxi_account_banned",
    })
  }
  if (rawCode === "UserIdentityNotVerified" || /实名认证/.test(msg)) {
    return new LingxiError(`WPS 灵犀账号需要实名认证或检查网络环境：${msg}`, {
      status: 403,
      code: "lingxi_identity_unverified",
    })
  }
  if (rawCode === "PermissionDenied" || rawCode === "AIDocsInsufficientRights" || fallbackStatus === 403) {
    return new LingxiError(msg || "WPS 灵犀账号暂无访问权限 (403)", {
      status: 403,
      code: "lingxi_permission_denied",
    })
  }
  if (rawCode === "AuditFailed") {
    return new LingxiError(msg || "内容触发灵犀安全审核，请调整提问内容。", {
      status: 400,
      code: "content_filter",
    })
  }
  if (rawCode === "PromptTokenExceedLimit") {
    return new LingxiError(msg || "单次会话上下文过长，请开启新会话重试。", {
      status: 400,
      code: "context_length_exceeded",
    })
  }
  if (
    fallbackStatus === 429 ||
    rawCode === "RateLimiter" ||
    rawCode === "Unavailable" ||
    rawCode === "Timeout" ||
    /等待用户较多|过于频繁|限流|rate.?limit/i.test(msg + " " + rawCode)
  ) {
    return new LingxiError(`灵犀服务限流/繁忙：${msg}`, {
      status: 429,
      code: "lingxi_rate_limited",
      retryAfter: 30,
    })
  }
  if (/credit|智点|余额不足|quota|exhausted|insufficient/i.test(msg + " " + rawCode)) {
    return new LingxiError(`灵犀智点额度不足：${msg}`, {
      status: 429,
      code: "lingxi_quota",
      retryAfter: 300,
    })
  }
  return new LingxiError(msg || fallbackMsg, {
    status: fallbackStatus || 502,
    code: rawCode || "lingxi_run_error",
  })
}

function commonHeaders(cookies, url = LINGXI_ORIGIN, extra = {}) {
  let sameOrigin = true
  try {
    sameOrigin = new URL(url).origin === LINGXI_ORIGIN
  } catch {}
  return {
    Accept: "application/json, text/plain, */*",
    "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
    Origin: LINGXI_ORIGIN,
    Referer: `${LINGXI_ORIGIN}/`,
    ...browserFetchHeaders(cookies, { sameOrigin }),
    ...(cookies ? { Cookie: serializeCookies(cookies) } : {}),
    ...extra,
  }
}

async function requestJson(
  url,
  { method = "GET", cookies, body, signal, onSetCookies, fetchImpl = globalThis.fetch } = {},
) {
  const headers = commonHeaders(
    cookies,
    url,
    body !== undefined ? { "Content-Type": "application/json" } : {},
  )
  const res = await fetchImpl(url, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    redirect: "manual",
    signal,
  })
  const sc = res.headers.getSetCookie?.() ?? []
  if (sc.length && onSetCookies) onSetCookies(sc)

  const text = await res.text()
  let data = null
  try {
    data = text ? JSON.parse(text) : null
  } catch {}

  if (!res.ok || isAuthErrorPayload(res.status, data)) {
    throw classifyLingxiError(data, res.status, `HTTP ${res.status} from ${new URL(url).pathname}`)
  }
  return data
}

export async function checkAuth(cookies, { signal, onSetCookies, fetchImpl } = {}) {
  const data = await requestJson(`${ACCOUNT_KDOCS_ORIGIN}/p/auth/check`, {
    method: "POST",
    cookies,
    signal: signal ?? AbortSignal.timeout(10_000),
    onSetCookies,
    fetchImpl,
  })
  if (data?.result !== "ok" || !data?.userid) {
    throw new LingxiError("WPS 账号未处于有效登录态。", {
      status: 401,
      code: "lingxi_auth_expired",
      signIn: "expired",
    })
  }
  return {
    userid: String(data.userid),
    nickname: String(data.nickname || "").trim(),
    isPlus: Boolean(data.is_plus),
  }
}

export async function fetchCatalog(cookies, { signal, onSetCookies, fetchImpl } = {}) {
  const [plansRes, modelsRes] = await Promise.all([
    requestJson(`${LINGXI_ORIGIN}/api/aioffice/v1/sessions/plans`, {
      cookies,
      signal: signal ?? AbortSignal.timeout(12_000),
      onSetCookies,
      fetchImpl,
    }),
    requestJson(`${LINGXI_ORIGIN}/api/aioffice/v1/sessions/models`, {
      cookies,
      signal: signal ?? AbortSignal.timeout(12_000),
      onSetCookies,
      fetchImpl,
    }).catch(() => null),
  ])

  const catalog = {}
  const plans = Array.isArray(plansRes?.data?.plans) ? plansRes.data.plans : []
  const planModels = Array.isArray(plansRes?.data?.models) ? plansRes.data.models : []
  const extraModels = Array.isArray(modelsRes?.data?.models) ? modelsRes.data.models : []

  for (const p of plans) {
    if (!p?.key) continue
    catalog[p.key] = {
      name: `灵犀 ${p.name || p.key}`,
      context: p.max_context_tokens || 1048576,
      output: p.max_new_tokens || 131072,
      rate: parseMultiplier(p.multiplier),
      reasoning: true,
      efforts: Array.isArray(p.reasoning_efforts) ? p.reasoning_efforts : [],
      tag: p.key === "plan_pro" ? "日常推荐" : p.key === "plan_max" ? "复杂任务" : p.tag || "",
    }
  }

  // Include "auto" from /sessions/models if present
  for (const m of extraModels) {
    if (m?.key === "auto" && !catalog.auto) {
      catalog.auto = {
        name: `灵犀 ${m.name || "自动"}`,
        context: 1048576,
        output: 131072,
        reasoning: true,
        efforts: [],
        tag: m.tag || "",
      }
    }
  }

  for (const m of planModels) {
    if (!m?.key) continue
    catalog[m.key] = {
      name: m.name || m.key,
      context: m.max_context_tokens || 1048576,
      output: m.max_new_tokens || 131072,
      rate: parseMultiplier(m.multiplier),
      reasoning: Array.isArray(m.reasoning_efforts) ? m.reasoning_efforts.length > 0 : true,
      efforts: Array.isArray(m.reasoning_efforts) ? m.reasoning_efforts : [],
      tag: m.tag || "",
    }
  }

  return Object.keys(catalog).length ? catalog : DEFAULT_CATALOG
}

export async function fetchUsage(cookies, { signal, onSetCookies, fetchImpl } = {}) {
  const [user, balRes] = await Promise.all([
    checkAuth(cookies, { signal, onSetCookies, fetchImpl }),
    requestJson(`${LINGXI_ORIGIN}/api/public/v1/credits/balance`, {
      cookies,
      signal: signal ?? AbortSignal.timeout(10_000),
      onSetCookies,
      fetchImpl,
    }),
  ])

  const d = balRes?.data ?? {}
  const totalBalance = Number(d.total_balance ?? 0)
  const bonusValue = Number(d.bonus_summary?.total_value ?? 0)
  const bonusConsumed = Number(d.bonus_summary?.total_consumed ?? 0)
  const purchasedValue = Number(d.purchased_summary?.total_value ?? 0)
  const purchasedConsumed = Number(d.purchased_summary?.total_consumed ?? 0)
  const totalLimit = bonusValue + purchasedValue
  const totalUsed = bonusConsumed + purchasedConsumed

  // Find soonest-expiring credit grant with positive balance
  const items = [
    ...(Array.isArray(d.bonus_credits) ? d.bonus_credits : []),
    ...(Array.isArray(d.purchased_credits) ? d.purchased_credits : []),
  ].filter((x) => Number(x?.balance) > 0 && x?.expire_time)

  items.sort((a, b) => Date.parse(a.expire_time) - Date.parse(b.expire_time))
  const soonest = items[0]

  const sub = d.active_subscription
  const planName = sub?.merchandise_name || (user.isPlus ? "WPS 会员" : "标准版")
  const userLabel = user.nickname ? `${user.nickname} (${user.userid})` : user.userid

  const windows = []
  if (totalLimit > 0) {
    windows.push({
      name: "智点额度",
      amount: totalUsed,
      limit: totalLimit,
      unit: "智点",
      display: `剩余 ${totalBalance} / 共 ${totalLimit} 智点`,
      ...(soonest
        ? {
            resetsAt: soonest.expire_time,
            runsOut: Number(soonest.balance),
            runsOutAt: soonest.expire_time,
          }
        : {}),
    })
  } else {
    windows.push({
      name: "智点余额",
      balance: totalBalance,
      unit: "智点",
      display: `剩余 ${totalBalance} 智点`,
    })
  }

  return {
    plan: planName,
    user: userLabel,
    ...(sub?.expire_time ? { until: sub.expire_time } : {}),
    windows,
  }
}

// Daily check-in via TaskCenter:
// 1. GET  /api/public/v1/tasks -> inspect task_key="daily_check_in"
// 2. POST /api/public/v1/tasks/daily_check_in/claim -> claim today's credits
export async function dailyCheckin(cookies, { signal, onSetCookies, fetchImpl } = {}) {
  const listRes = await requestJson(`${LINGXI_ORIGIN}/api/public/v1/tasks`, {
    cookies,
    signal: signal ?? AbortSignal.timeout(12_000),
    onSetCookies,
    fetchImpl,
  })
  if (listRes?.result && listRes.result !== "ok") {
    return {
      outcome: "failed",
      message: String(listRes.hint || listRes.msg || `获取签到任务失败 (${listRes.result})`),
    }
  }

  const tasks = Array.isArray(listRes?.data?.tasks) ? listRes.data.tasks : []
  const daily = tasks.find((t) => t?.task_key === "daily_check_in" || t?.type === "daily")
  if (!daily) {
    return { outcome: "inactive", message: "当前账号未返回每日签到任务" }
  }

  const extra = daily.extra ?? {}
  const days = Array.isArray(extra.check_in_days) ? extra.check_in_days : []
  const todayDay = Number(extra.today_day ?? 0)
  const todayEntry = days.find((d) => Number(d?.day) === todayDay)
  const baseReward = Number(todayEntry?.reward ?? extra.today_reward ?? daily.reward_amount ?? 0)
  const baseStreak = Number(extra.consecutive_days ?? 0)

  if (todayEntry?.status === "claimed" || daily.status === "claimed") {
    const details = [
      baseStreak > 0 ? `已连续 ${baseStreak} 天` : "",
      baseReward > 0 ? `今日领 ${baseReward} 智点` : "",
    ].filter(Boolean)
    return {
      outcome: "done",
      ...(baseReward > 0 ? { credit: baseReward } : {}),
      ...(baseStreak > 0 ? { streak: baseStreak } : {}),
      message: "今日已签到" + (details.length ? `（${details.join("，")}）` : ""),
    }
  }

  if (todayEntry && todayEntry.status !== "available" && daily.status !== "claimable") {
    return {
      outcome: "ineligible",
      message: `今日签到暂不可领（状态：${todayEntry.status || daily.status || "unknown"}）`,
    }
  }

  const claimRes = await requestJson(`${LINGXI_ORIGIN}/api/public/v1/tasks/daily_check_in/claim`, {
    method: "POST",
    cookies,
    signal: signal ?? AbortSignal.timeout(12_000),
    onSetCookies,
    fetchImpl,
  })

  if (claimRes?.result !== "ok") {
    const hint = String(claimRes?.hint || claimRes?.msg || "签到失败，请稍后重试")
    if (/已签到|已领取|claimed|already/i.test(hint)) {
      return {
        outcome: "done",
        ...(baseReward > 0 ? { credit: baseReward } : {}),
        ...(baseStreak > 0 ? { streak: baseStreak } : {}),
        message: hint,
      }
    }
    if (/captcha|验证码|人机/i.test(hint)) {
      return { outcome: "captcha", message: hint }
    }
    return { outcome: "failed", message: hint }
  }

  const newExtra = claimRes?.data?.extra ?? extra
  const reward = Number(newExtra?.today_reward ?? claimRes?.data?.reward_amount ?? baseReward ?? 0)
  const streak = Number(newExtra?.consecutive_days ?? (baseStreak > 0 ? baseStreak : 1))
  const parts = [
    reward > 0 ? `获得 ${reward} 智点` : "",
    streak > 0 ? `连续 ${streak} 天` : "",
  ].filter(Boolean)

  return {
    outcome: "claimed",
    ...(reward > 0 ? { credit: reward } : {}),
    ...(streak > 0 ? { streak } : {}),
    message: parts.length ? `签到成功（${parts.join("，")}）` : "签到成功",
  }
}

export async function createCoworkSession(cookies, { signal, onSetCookies, fetchImpl } = {}) {
  const data = await requestJson(`${LINGXI_ORIGIN}/api/aioffice/v1/cowork/sessions`, {
    method: "POST",
    cookies,
    body: { session_type: "cowork_web" },
    signal: signal ?? AbortSignal.timeout(15_000),
    onSetCookies,
    fetchImpl,
  })
  const sessionId = String(data?.data?.session_id ?? "").trim()
  if (!sessionId) {
    throw new LingxiError(
      `创建灵犀会话失败：${data?.msg || data?.result || "未返回 session_id"}`,
      { status: 502, code: "lingxi_session_create_failed" },
    )
  }
  return sessionId
}

export async function stopCoworkCompletion(cookies, sessionId, { fetchImpl = globalThis.fetch } = {}) {
  if (!sessionId) return
  try {
    await fetchImpl(
      `${LINGXI_ORIGIN}/api/aioffice/v1/sessions/${encodeURIComponent(sessionId)}/completions`,
      {
        method: "DELETE",
        headers: commonHeaders(cookies),
        signal: AbortSignal.timeout(5_000),
      },
    )
  } catch {}
}

export async function deleteCoworkSession(cookies, sessionId, { fetchImpl = globalThis.fetch } = {}) {
  if (!sessionId) return
  try {
    await fetchImpl(`${LINGXI_ORIGIN}/api/aioffice/v1/sessions/${encodeURIComponent(sessionId)}`, {
      method: "DELETE",
      headers: commonHeaders(cookies),
      signal: AbortSignal.timeout(5_000),
    })
  } catch {}
}

function safeParseJson(v) {
  if (typeof v !== "string") return v && typeof v === "object" ? v : {}
  try {
    const parsed = JSON.parse(v)
    return parsed && typeof parsed === "object" ? parsed : {}
  } catch {
    return {}
  }
}

export async function askLingxiWs({
  cookies,
  sessionId,
  text,
  expectModel = "plan_pro",
  reasoningEffort = "",
  mode = "agent",
  onDelta,
  onSetCookies,
  signal,
  wsConnect = connectWebSocket,
  fetchImpl = globalThis.fetch,
}) {
  const wsUrl = `wss://lingxi.kdocs.cn/api/aioffice/v1/cowork/sessions/${encodeURIComponent(
    sessionId,
  )}/sandbox/completions/ws`

  let ws
  try {
    ws = await wsConnect(wsUrl, {
      headers: {
        Origin: LINGXI_ORIGIN,
        "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8,en-GB;q=0.7,en-US;q=0.6",
        "Accept-Encoding": "gzip, deflate, br, zstd",
        "Sec-WebSocket-Extensions": "permessage-deflate; client_max_window_bits",
        "User-Agent": resolveUserAgent(cookies),
        Cookie: serializeCookies(cookies),
      },
      signal,
      connectTimeoutMs: 20_000,
    })
  } catch (err) {
    if (err instanceof UpgradeError) {
      const sc = err.headers?.["set-cookie"]
      if (Array.isArray(sc) && sc.length && onSetCookies) onSetCookies(sc)
      let bodyJson = null
      try {
        bodyJson = JSON.parse(err.body)
      } catch {}
      if (isAuthErrorPayload(err.status, bodyJson)) {
        throw new LingxiError("灵犀 WebSocket 鉴权失败，Cookie 已过期，请重新登录。", {
          status: 401,
          code: "lingxi_auth_expired",
          signIn: "expired",
        })
      }
      if (err.status === 404) {
        throw new LingxiError(`灵犀会话 ${sessionId} 不存在或已失效。`, {
          status: 404,
          code: "lingxi_session_not_found",
        })
      }
      throw new LingxiError(err.message, { status: err.status || 502, code: "lingxi_ws_upgrade_failed" })
    }
    throw err
  }

  if (ws.headers?.["set-cookie"] && onSetCookies) {
    const rawSc = ws.headers["set-cookie"]
    onSetCookies(Array.isArray(rawSc) ? rawSc : [rawSc])
  }

  onDelta?.({ type: "open" })

  const payload = {
    event: "user.input",
    data: {
      agent_input: {
        text,
        files: [],
        refs: [],
        current_mode: mode || "agent",
        expect_model: expectModel || "plan_pro",
        ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
        permission_mode: "default",
        browser_plugin_enabled: false,
        composer_prediction_enabled: false,
        file_ids: [],
        upload_ids: [],
      },
      headers: {
        client_type: "pc_web",
        open_position: "copilotchat_web",
      },
    },
  }

  return await new Promise((resolve, reject) => {
    let done = false
    let fullText = ""
    let fullReasoning = ""
    const textById = new Map()
    const reasoningById = new Map()

    const finish = (fn, val) => {
      if (done) return
      done = true
      signal?.removeEventListener("abort", onAbort)
      try {
        ws.close(1000)
      } catch {}
      fn(val)
    }

    const onAbort = () => {
      stopCoworkCompletion(cookies, sessionId, { fetchImpl })
      finish(
        reject,
        signal?.reason ?? Object.assign(new Error("Request aborted"), { name: "AbortError" }),
      )
    }
    if (signal?.aborted) return onAbort()
    signal?.addEventListener("abort", onAbort, { once: true })

    ws.on("error", (err) => {
      finish(
        reject,
        new LingxiError(`灵犀 WebSocket 通信错误：${err?.message ?? err}`, {
          status: 502,
          code: "lingxi_ws_error",
        }),
      )
    })

    ws.on("close", ({ code, reason }) => {
      if (done) return
      if (fullText || fullReasoning) {
        finish(resolve, { text: fullText, reasoning: fullReasoning })
      } else {
        finish(
          reject,
          new LingxiError(
            `灵犀 WebSocket 在收到完整回复前断开 (code=${code}${reason ? `, reason=${reason}` : ""})`,
            { status: 502, code: "lingxi_ws_closed" },
          ),
        )
      }
    })

    ws.on("message", ({ data }) => {
      if (done) return
      let frame
      try {
        frame = JSON.parse(String(data))
      } catch {
        return
      }
      const ev = String(frame?.event ?? "")
      const d = safeParseJson(frame?.data)

      if (ev === "component.content") {
        const ctype = d?.type
        const cid = String(d?.id ?? "")
        const delta = typeof d?.delta === "string" ? d.delta : ""
        if (!delta) return
        if (ctype === "c_text") {
          fullText += delta
          if (cid) textById.set(cid, (textById.get(cid) ?? "") + delta)
          onDelta?.({ contentDelta: delta })
        } else if (ctype === "c_reasoning") {
          fullReasoning += delta
          if (cid) reasoningById.set(cid, (reasoningById.get(cid) ?? "") + delta)
          onDelta?.({ reasoningDelta: delta })
        }
        return
      }

      if (ev === "component.end") {
        const ctype = d?.type
        const cid = String(d?.id ?? "")
        const rawFull =
          typeof d?.full_content === "string"
            ? d.full_content
            : typeof d?.full_content?.content === "string"
              ? d.full_content.content
              : ""
        if (ctype === "c_text" && rawFull) {
          const already = cid ? textById.get(cid) ?? "" : fullText
          if (!already) {
            fullText += rawFull
            if (cid) textById.set(cid, rawFull)
            onDelta?.({ contentDelta: rawFull })
          }
        } else if (ctype === "c_reasoning" && rawFull) {
          const already = cid ? reasoningById.get(cid) ?? "" : fullReasoning
          if (!already) {
            fullReasoning += rawFull
            if (cid) reasoningById.set(cid, rawFull)
            onDelta?.({ reasoningDelta: rawFull })
          }
        }
        return
      }

      if (ev === "error") {
        const errCode = String(d?.code ?? d?.result ?? "")
        if (errCode === "invalid_run_event") return
        return finish(reject, classifyLingxiError(d, 502, "灵犀执行出错"))
      }

      if (ev === "run.end" || ev === "stream.end" || ev === "done" || ev === "force.stop") {
        return finish(resolve, {
          text: fullText,
          reasoning: fullReasoning,
          runInfo: d,
        })
      }
    })

    try {
      ws.send(JSON.stringify(payload))
    } catch (err) {
      finish(reject, err)
    }
  })
}
