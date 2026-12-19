// Magpie / OpenCode v1 Provider Plugin for WPS Lingxi (lingxi.kdocs.cn).
import { randomBytes } from "node:crypto"
import { join } from "node:path"
import {
  HTTP_REFRESH_MARKER,
  computeExpiresAt,
  mergeSetCookies,
  parseCookieHeader,
  profileRoot,
  renewByBrowser,
  renewByHttp,
  signIn,
} from "./browser.mjs"
import {
  DEFAULT_CATALOG,
  LingxiError,
  askLingxiWs,
  checkAuth,
  createCoworkSession,
  dailyCheckin,
  deleteCoworkSession,
  fetchCatalog,
  fetchUsage,
  toMagpieModels,
} from "./lingxi.mjs"
import { buildCompletion, streamSSE } from "./openai.mjs"
import {
  buildInputText,
  hasActiveTools,
  isEphemeralHelperRequest,
  messagePrefixDigest,
} from "./prompt.mjs"

export const PROVIDER_ID = "wps-lingxi"
export const BASE_URL = "https://wps-lingxi.invalid/v1"
const REFRESH_LEAD_MS = 6 * 3600 * 1000
const CONV_HEADER = "x-lingxi-conversation"
const MAGPIE_CONV_HEADER = "x-magpie-conversation"
const MAX_CACHED_CONVERSATIONS = 200

const jsonError = (status, message, type = "lingxi_error", extraHeaders = {}) =>
  new Response(JSON.stringify({ error: { message, type } }), {
    status,
    headers: { "Content-Type": "application/json", ...extraHeaders },
  })

function cookiesFromAuth(auth) {
  if (!auth) return null
  if (auth.type === "api" && auth.key) {
    const parsed = parseCookieHeader(auth.key)
    return Object.keys(parsed).length ? parsed : null
  }
  if (auth.access) {
    try {
      const parsed = JSON.parse(auth.access)
      if (parsed?.cookies && typeof parsed.cookies === "object") return { ...parsed.cookies }
    } catch {
      const parsed = parseCookieHeader(auth.access)
      if (Object.keys(parsed).length) return parsed
    }
  }
  return null
}

function accountLabel(user) {
  return user?.nickname ? `${user.nickname} (${user.userid})` : `WPS ${user?.userid ?? "User"}`
}

function signInFailureMessage(res) {
  const detail = res?.error ? `（${res.error}）` : ""
  if (res?.state === "away") {
    return `登录窗口尚未跳转到 lingxi.kdocs.cn 就已结束${detail}。请重试并在扫码后等待灵犀首页加载完成（窗口会自动关闭）。`
  }
  if (res?.state === "refused") {
    return `已打开灵犀页面，但服务端校验 Cookie 未通过${detail}。请确认网络或代理一致后重试。`
  }
  return res?.closed ? "登录窗口在完成登录前被关闭，请重试。" : "5 分钟内未完成 WPS 灵犀登录，请重试。"
}

function canExtendSession(prevSentDigest, nextDigest, nextMessages) {
  if (!Array.isArray(prevSentDigest) || !Array.isArray(nextDigest)) return 0
  const n = prevSentDigest.length
  if (n === 0 || nextDigest.length <= n + 1) return 0
  for (let i = 0; i < n; i++) {
    if (prevSentDigest[i] !== nextDigest[i]) return 0
  }
  if (nextMessages?.[n]?.role !== "assistant") return 0
  return n + 1
}

function createPlugin(input = {}, pluginOptions = {}, deps = {}) {
  const client = input?.client
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch
  const wsConnect = deps.wsConnect
  const browserApi = deps.browser ?? { signIn, renewByHttp, renewByBrowser, profileRoot }

  const getOpts = () => {
    const guiOpts =
      typeof input?.magpie?.options === "function"
        ? input.magpie.options(PROVIDER_ID) ?? {}
        : input?.magpie?.options && typeof input.magpie.options === "object"
          ? input.magpie.options
          : {}
    const merged = {
      mode: "agent",
      reuseConversationSession: true,
      deleteSessionAfterReply: "auto",
      includeSystemPrompt: true,
      sessionId: "",
      ...(pluginOptions ?? {}),
      ...guiOpts,
    }
    // Map native Magpie GUI switches (auth.options) onto internal settings
    // without letting default `false` GUI switches clobber explicit JSON options.
    if (guiOpts.delete_after_reply === true || pluginOptions?.deleteSessionAfterReply === true) {
      merged.deleteSessionAfterReply = true
    } else if (pluginOptions?.deleteSessionAfterReply === false || guiOpts.auto_delete_helper === false) {
      merged.deleteSessionAfterReply = false
    } else if (guiOpts.auto_delete_helper === true) {
      merged.deleteSessionAfterReply = "auto"
    }
    if (guiOpts.hide_system_prompt === true || pluginOptions?.includeSystemPrompt === false) {
      merged.includeSystemPrompt = false
    }
    return merged
  }

  const catalogCache = new Map()
  const conversationSessions = new Map()
  const inflightRenewals = new Map()

  const rememberConversation = (mapKey, entry) => {
    if (conversationSessions.has(mapKey)) conversationSessions.delete(mapKey)
    conversationSessions.set(mapKey, entry)
    if (conversationSessions.size > MAX_CACHED_CONVERSATIONS) {
      const oldest = conversationSessions.keys().next().value
      if (oldest) conversationSessions.delete(oldest)
    }
  }

  const persistCookies = (auth, nextCookies, extra = {}) => {
    const access = JSON.stringify({ cookies: nextCookies })
    const expires = extra.expires ?? auth?.expires ?? computeExpiresAt(nextCookies)
    const body = {
      type: "oauth",
      access,
      refresh: auth?.refresh || HTTP_REFRESH_MARKER,
      expires,
      accountId: extra.accountId ?? auth?.accountId,
      uid: extra.uid ?? auth?.uid,
    }
    client?.auth?.set?.({ path: { id: PROVIDER_ID }, body })?.catch?.(() => {})
    return body
  }

  const makeCookieUpdater = (state) => (sc) => {
    const m = mergeSetCookies(state.cookies, sc)
    if (m.changed) {
      Object.assign(state.cookies, m.cookies)
      state.auth = { ...state.auth, ...persistCookies(state.auth, state.cookies) }
    }
  }

  const renewAccount = async (auth) => {
    const cookies = cookiesFromAuth(auth)
    if (!cookies) {
      throw Object.assign(new Error("未找到灵犀 Cookie，请重新登录。"), { signIn: "expired" })
    }
    const lockKey = auth?.uid || auth?.accountId || cookies.wps_sid || "default"
    if (inflightRenewals.has(lockKey)) return inflightRenewals.get(lockKey)

    const job = (async () => {
      const httpRes = await browserApi.renewByHttp(cookies, fetchImpl)
      if (httpRes?.cookies) {
        return {
          access: JSON.stringify({ cookies: httpRes.cookies }),
          refresh: auth?.refresh || HTTP_REFRESH_MARKER,
          expires: httpRes.expires,
          accountId: accountLabel(httpRes.user),
          uid: String(httpRes.user.userid),
          cookies: httpRes.cookies,
        }
      }

      if (auth?.refresh && auth.refresh !== HTTP_REFRESH_MARKER) {
        const brRes = await browserApi.renewByBrowser(auth.refresh, {
          before: cookies,
          ready: (c) => checkAuth(c, { fetchImpl }),
        })
        if (brRes?.cookies) {
          return {
            access: JSON.stringify({ cookies: brRes.cookies }),
            refresh: auth.refresh,
            expires: brRes.expires,
            accountId: accountLabel(brRes.user),
            uid: String(brRes.user.userid),
            cookies: brRes.cookies,
          }
        }
      }

      throw Object.assign(new Error("WPS 灵犀 Cookie 已过期且自动续期失败，请重新登录。"), {
        signIn: "expired",
      })
    })().finally(() => {
      inflightRenewals.delete(lockKey)
    })

    inflightRenewals.set(lockKey, job)
    return job
  }

  // Runs op({ cookies, onSetCookies, renewed }) and retries once after renewing
  // credentials if the upstream indicates signIn === "expired".
  const runWithAutoRenew = async (initialAuth, op) => {
    const cookies = cookiesFromAuth(initialAuth)
    if (!cookies) {
      throw Object.assign(new Error("尚未登录 WPS 灵犀"), { signIn: "expired" })
    }
    const state = { auth: initialAuth, cookies }
    const onSetCookies = makeCookieUpdater(state)
    try {
      return await op({ state, onSetCookies, renewed: false })
    } catch (err) {
      if (err?.signIn !== "expired") throw err
      const refreshed = await renewAccount(state.auth)
      state.cookies = refreshed.cookies
      state.auth = { ...state.auth, ...persistCookies(state.auth, state.cookies, refreshed) }
      return await op({ state, onSetCookies, renewed: true })
    }
  }

  return {
    config: async (cfg) => {
      cfg.provider ??= {}
      cfg.provider[PROVIDER_ID] ??= {
        name: "WPS 灵犀",
        npm: "@ai-sdk/openai-compatible",
        api: BASE_URL,
      }
      cfg.provider[PROVIDER_ID].models = {
        ...toMagpieModels(DEFAULT_CATALOG),
        ...(cfg.provider[PROVIDER_ID].models ?? {}),
      }
    },

    "chat.headers": async (hookInput, output) => {
      if (hookInput?.model?.providerID === PROVIDER_ID && hookInput?.sessionID) {
        output.headers[CONV_HEADER] = String(hookInput.sessionID)
      }
    },

    provider: {
      id: PROVIDER_ID,
      async models(_provider, { auth } = {}) {
        if (!cookiesFromAuth(auth)) {
          const fallback = toMagpieModels(DEFAULT_CATALOG)
          fallback[Symbol.for("magpie.fellBack")] = true
          return fallback
        }
        const acctKey = auth?.uid || auth?.accountId || "default"
        try {
          const live = await runWithAutoRenew(auth, ({ state, onSetCookies }) =>
            fetchCatalog(state.cookies, { fetchImpl, onSetCookies }),
          )
          catalogCache.set(acctKey, live)
          return toMagpieModels(live)
        } catch (err) {
          if (err?.signIn === "expired") throw err
          const cached = catalogCache.get(acctKey)
          const out = toMagpieModels(cached ?? DEFAULT_CATALOG)
          if (!cached) out[Symbol.for("magpie.fellBack")] = true
          return out
        }
      },
    },

    auth: {
      provider: PROVIDER_ID,
      maxConcurrency: 1,
      refreshLead: REFRESH_LEAD_MS,
      options: [
        {
          key: "auto_delete_helper",
          label: "Auto-clean title/helper sessions",
          labels: { zh: "自动清理标题生成会话" },
          description: "Auto-delete one-off title generation sessions created by chat clients.",
          descriptions: { zh: "自动删除客户端后台发起的「生成标题」等一次性临时会话。" },
          default: true,
        },
        {
          key: "delete_after_reply",
          label: "Delete session after every reply",
          labels: { zh: "回复后删除历史会话（0 残留）" },
          description: "Delete the Lingxi session right after each reply so no history remains.",
          descriptions: { zh: "每次回复完成后删除灵犀临时会话，网页端不留历史记录。" },
          default: false,
        },
        {
          key: "hide_system_prompt",
          label: "Hide client system prompt",
          labels: { zh: "隐藏客户端 System Prompt" },
          description: "Omit client system prompts in plain chat requests.",
          descriptions: { zh: "纯对话模式下不发送客户端自带系统提示词，仅发提问正文。" },
          default: false,
        },
      ],

      async refresh(auth) {
        const renewed = await renewAccount(auth)
        return {
          access: renewed.access,
          refresh: renewed.refresh,
          expires: renewed.expires,
          accountId: renewed.accountId,
          uid: renewed.uid,
        }
      },

      async checkin(getAuth) {
        const auth = await getAuth()
        try {
          return await runWithAutoRenew(auth, ({ state, onSetCookies }) =>
            dailyCheckin(state.cookies, { fetchImpl, onSetCookies }),
          )
        } catch (err) {
          if (err?.signIn === "expired" || err instanceof LingxiError) {
            return { outcome: "failed", message: String(err.message ?? err) }
          }
          throw err
        }
      },

      async usage(getAuth) {
        const auth = await getAuth()
        try {
          return await runWithAutoRenew(auth, async ({ state, onSetCookies, renewed }) => {
            const u = await fetchUsage(state.cookies, { fetchImpl, onSetCookies })
            return renewed ? { ...u, signIn: "renewed" } : u
          })
        } catch (err) {
          return {
            plan: "",
            windows: [],
            error: String(err?.message ?? err),
            signIn: err?.signIn === "expired" ? "expired" : "kept",
          }
        }
      },

      methods: [
        {
          type: "oauth",
          label: "打开浏览器扫码/登录 WPS 灵犀（推荐）",
          async authorize(_inputs, ctx) {
            return {
              url: "",
              method: "auto",
              instructions:
                "将打开一个独立的浏览器窗口（不影响你平时正在用的 Chrome），请在窗口中通过微信/WPS 扫码或手机号登录灵犀；登录跳转回灵犀首页后窗口会自动关闭并保存凭证。",
              async callback(_code, cbCtx) {
                const sig = cbCtx?.signal ?? ctx?.signal
                const profile = join(browserApi.profileRoot(), randomBytes(6).toString("hex"))
                let res
                try {
                  res = await browserApi.signIn(profile, {
                    signal: sig,
                    ready: (c) => checkAuth(c, { fetchImpl }),
                  })
                } catch (err) {
                  return { type: "failed", error: "启动浏览器登录失败：" + String(err?.message ?? err) }
                }
                if (!res?.cookies || !res?.ready) {
                  return { type: "failed", error: signInFailureMessage(res) }
                }
                const user = res.ready
                return {
                  type: "success",
                  access: JSON.stringify({ cookies: res.cookies }),
                  refresh: profile,
                  expires: computeExpiresAt(res.cookies),
                  accountId: accountLabel(user),
                  uid: user.userid,
                }
              },
            }
          },
        },
        {
          type: "oauth",
          label: "粘贴浏览器 Cookie 登录",
          prompts: [
            {
              type: "password",
              key: "cookie",
              message: "粘贴 lingxi.kdocs.cn 请求头中的完整 Cookie（含 wps_sid / kso_sid）",
              placeholder: "_ku=1; kso_sid=...; wps_sid=...; cv=...",
              validate: (v) =>
                String(v ?? "").includes("wps_sid=")
                  ? undefined
                  : "Cookie 中需包含 wps_sid=...（建议直接从 DevTools 复制完整 Cookie 请求头）",
            },
          ],
          async authorize(inputs) {
            const cookies = parseCookieHeader(inputs?.cookie ?? "")
            if (!cookies.wps_sid) {
              return { type: "failed", error: "未解析到 wps_sid，请粘贴完整的 Cookie 字符串。" }
            }
            let user
            try {
              user = await checkAuth(cookies, {
                fetchImpl,
                onSetCookies: (sc) => {
                  const m = mergeSetCookies(cookies, sc)
                  if (m.changed) Object.assign(cookies, m.cookies)
                },
              })
            } catch (err) {
              return { type: "failed", error: "Cookie 校验失败：" + String(err?.message ?? err) }
            }
            return {
              url: "",
              method: "auto",
              instructions: `已验证 WPS 灵犀账号：${accountLabel(user)}`,
              async callback() {
                return {
                  type: "success",
                  access: JSON.stringify({ cookies }),
                  refresh: HTTP_REFRESH_MARKER,
                  expires: computeExpiresAt(cookies),
                  accountId: accountLabel(user),
                  uid: user.userid,
                }
              },
            }
          },
        },
      ],

      loader: async (getAuth) => ({
        baseURL: BASE_URL,
        apiKey: "wps-lingxi",
        async fetch(reqInput, init = {}) {
          const request = reqInput instanceof Request ? new Request(reqInput, init) : null
          const url = new URL(request ? request.url : String(reqInput))
          const method = request ? request.method : init.method ?? "GET"
          if (url.origin !== new URL(BASE_URL).origin || !url.pathname.endsWith("/chat/completions") || method !== "POST") {
            return jsonError(404, "WPS 灵犀插件仅支持 POST /v1/chat/completions。", "not_found")
          }

          const signal = request ? request.signal : init.signal
          const headers = new Headers(request ? request.headers : init.headers)
          let body
          try {
            const rawBody = request
              ? await request.text()
              : typeof init.body === "string"
                ? init.body
                : await new Response(init.body).text()
            body = JSON.parse(rawBody)
          } catch {
            return jsonError(400, "请求体不是有效的 JSON。", "invalid_request_error")
          }

          let auth = await getAuth()
          if (!cookiesFromAuth(auth)) {
            return jsonError(401, "WPS 灵犀账号未登录。", "authentication_error", {
              "X-Magpie-Sign-In": "expired",
            })
          }

          // Opportunistic renewal for OpenCode / hosts that don't invoke auth.refresh
          if (auth?.expires && auth.expires > 0 && auth.expires - Date.now() < 60_000) {
            try {
              const renewed = await renewAccount(auth)
              auth = { ...auth, ...persistCookies(auth, renewed.cookies, renewed) }
            } catch {}
          }

          const opts = getOpts()
          const acctKey = auth?.uid || auth?.accountId || "default"
          const modelId = String(body.model ?? "plan_pro").replace(/^wps-lingxi\//, "")
          const effort = String(body.reasoning_effort ?? body.reasoning?.effort ?? "")
          const parseTools = hasActiveTools(body)
          const convId =
            headers.get(CONV_HEADER) ||
            headers.get(MAGPIE_CONV_HEADER) ||
            (typeof body.user === "string" ? body.user : "")

          const includeSystemPrompt = opts.includeSystemPrompt !== false
          const deleteMode = opts.deleteSessionAfterReply

          const resolveSessionAndPrompt = async (cookies, onSetCookies, forceNewSession = false) => {
            const fixedSession = String(opts.sessionId ?? "").trim()
            if (fixedSession && !forceNewSession) {
              return {
                sessionId: fixedSession,
                text: buildInputText(body, { reusedCount: 0, includeSystemPrompt }),
                digest: null,
                convMapKey: null,
                shouldDelete: false,
              }
            }

            const ephemeral =
              deleteMode === true || (deleteMode === "auto" && isEphemeralHelperRequest(body))
            if (ephemeral) {
              const sessionId = await createCoworkSession(cookies, {
                signal,
                onSetCookies,
                fetchImpl,
              })
              return {
                sessionId,
                text: buildInputText(body, { reusedCount: 0, includeSystemPrompt }),
                digest: null,
                convMapKey: null,
                shouldDelete: true,
              }
            }

            const canReuse = Boolean(opts.reuseConversationSession && !forceNewSession)
            const digest = canReuse ? messagePrefixDigest(body.messages) : null

            if (canReuse && digest) {
              // 1. Exact conversation-id match (when Magpie / client provides one)
              if (convId) {
                const exactKey = `${acctKey}:${convId}`
                const prev = conversationSessions.get(exactKey)
                const reusedCount = prev ? canExtendSession(prev.digest, digest, body.messages) : 0
                if (reusedCount > 0) {
                  return {
                    sessionId: prev.sessionId,
                    text: buildInputText(body, { reusedCount, includeSystemPrompt }),
                    digest,
                    convMapKey: exactKey,
                    shouldDelete: false,
                  }
                }
              }
              // 2. Fallback prefix match for OpenAI clients without conversation IDs (e.g. Kelivo)
              const prefix = `${acctKey}:`
              const entries = [...conversationSessions.entries()].reverse()
              for (const [k, prev] of entries) {
                if (!k.startsWith(prefix)) continue
                const reusedCount = canExtendSession(prev.digest, digest, body.messages)
                if (reusedCount > 0) {
                  return {
                    sessionId: prev.sessionId,
                    text: buildInputText(body, { reusedCount, includeSystemPrompt }),
                    digest,
                    convMapKey: k,
                    shouldDelete: false,
                  }
                }
              }
            }

            const sessionId = await createCoworkSession(cookies, {
              signal,
              onSetCookies,
              fetchImpl,
            })
            const convMapKey = canReuse
              ? convId
                ? `${acctKey}:${convId}`
                : `${acctKey}:auto:${sessionId}`
              : null
            return {
              sessionId,
              text: buildInputText(body, { reusedCount: 0, includeSystemPrompt }),
              digest,
              convMapKey,
              shouldDelete: false,
            }
          }

          const executeTurn = (onDelta, turnSignal, retriedSession = false) =>
            runWithAutoRenew(auth, async ({ state, onSetCookies }) => {
              const target = await resolveSessionAndPrompt(state.cookies, onSetCookies, retriedSession)
              try {
                const res = await askLingxiWs({
                  cookies: state.cookies,
                  sessionId: target.sessionId,
                  text: target.text,
                  expectModel: modelId,
                  reasoningEffort: ["low", "high", "max"].includes(effort) ? effort : "",
                  mode: opts.mode || "agent",
                  onDelta,
                  onSetCookies,
                  signal: turnSignal,
                  wsConnect,
                  fetchImpl,
                })
                if (target.shouldDelete) {
                  await deleteCoworkSession(state.cookies, target.sessionId, { fetchImpl })
                } else if (target.convMapKey && target.digest) {
                  rememberConversation(target.convMapKey, {
                    sessionId: target.sessionId,
                    digest: target.digest,
                  })
                }
                return res
              } catch (err) {
                if (target.shouldDelete) {
                  await deleteCoworkSession(state.cookies, target.sessionId, { fetchImpl })
                }
                if (err?.code === "lingxi_session_not_found" && !retriedSession) {
                  if (target.convMapKey) conversationSessions.delete(target.convMapKey)
                  return executeTurn(onDelta, turnSignal, true)
                }
                if (err?.code === "context_length_exceeded" && target.convMapKey) {
                  conversationSessions.delete(target.convMapKey)
                }
                throw err
              }
            })

          const reqId = "chatcmpl-" + randomBytes(8).toString("hex")
          const promptTokens = Math.max(1, Math.ceil(JSON.stringify(body.messages ?? []).length / 3))

          try {
            if (body.stream) {
              return await streamSSE({
                id: reqId,
                model: modelId,
                parseTools,
                promptTokens,
                signal,
                newId: deps.newId,
                ask: (onDelta, sig) => executeTurn(onDelta, sig),
              })
            }
            const final = await executeTurn(undefined, signal)
            return Response.json(
              buildCompletion({
                id: reqId,
                model: modelId,
                final,
                parseTools,
                promptTokens,
                newId: deps.newId,
              }),
            )
          } catch (err) {
            if (err?.name === "AbortError" || err?.name === "TimeoutError") throw err
            if (err?.signIn === "expired") {
              return jsonError(401, String(err.message || "WPS 灵犀登录已过期"), "authentication_error", {
                "X-Magpie-Sign-In": "expired",
              })
            }
            const status = err instanceof LingxiError ? err.status : 502
            const extraHeaders =
              err instanceof LingxiError && err.retryAfter
                ? { "Retry-After": String(err.retryAfter) }
                : {}
            return jsonError(status, String(err?.message ?? err), err?.code ?? "lingxi_error", extraHeaders)
          }
        },
      }),
    },
  }
}

// IMPORTANT: Magpie treats every top-level exported function as a plugin.
// Only export the default plugin factory and a non-function `_internal` object!
export default async function WpsLingxiProviderPlugin(input, options) {
  return createPlugin(input, options)
}

export const _internal = {
  PROVIDER_ID,
  BASE_URL,
  createPlugin,
  cookiesFromAuth,
}
