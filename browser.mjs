// Browser sign-in & dual-layer Cookie renewal for WPS Lingxi (lingxi.kdocs.cn):
// 1. Browser sign-in opens an isolated Chrome/Edge/Chromium/Brave window on a
//    dedicated profile (--user-data-dir), never touching the user's everyday
//    browser or macOS Keychain. Once login redirects to lingxi.kdocs.cn and
//    server verification passes, cookies are captured via CDP and the window
//    closes automatically.
// 2. HTTP renewal calls WPS Passport's official refresh endpoint
//    (POST https://account.kdocs.cn/passport/secure/api/grant_token) using
//    kso_sid + cv cookies to slide wps_sid / kso_sid / nexp / exp forward.
// 3. Headless browser renewal falls back to opening the saved isolated profile
//    with --headless=new if HTTP grant_token cannot renew on its own.
import { spawn } from "node:child_process"
import { chmodSync, existsSync, mkdirSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"

const LINGXI_HOME = "https://lingxi.kdocs.cn/"
const SINGLESIGN_CB = "https://account.kdocs.cn/passport/singlesign?cb=" + encodeURIComponent(LINGXI_HOME)
export const SIGN_IN_URL =
  "https://account.wps.cn/?protocolnames=lingxi_privacy,lingxi_agreements&cb=" + encodeURIComponent(SINGLESIGN_CB)

export const HTTP_REFRESH_MARKER = "kso-grant"

function platformInfo(platform = process.platform) {
  if (platform === "win32") {
    return { osToken: "Windows NT 10.0; Win64; x64", chPlatform: '"Windows"' }
  }
  if (platform === "linux") {
    return { osToken: "X11; Linux x86_64", chPlatform: '"Linux"' }
  }
  return { osToken: "Macintosh; Intel Mac OS X 10_15_7", chPlatform: '"macOS"' }
}

const DEFAULT_CHROME_VER = "135.0.0.0"

export const DEFAULT_UA = `Mozilla/5.0 (${platformInfo().osToken}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${DEFAULT_CHROME_VER} Safari/537.36`

function chromeVersionFromCookies(cookies) {
  const rawWpsUa = cookies?.wpsua
  if (typeof rawWpsUa === "string" && rawWpsUa) {
    try {
      const decoded = Buffer.from(decodeURIComponent(rawWpsUa), "base64").toString("utf8")
      const m = /Chrome\/(\d+\.\d+\.\d+\.\d+)/.exec(decoded) || /Chrome_(\d+\.\d+\.\d+\.\d+)/.exec(decoded)
      if (m) return m[1]
    } catch {}
  }
  return DEFAULT_CHROME_VER
}

// Infer matching User-Agent from WPS's `wpsua` cookie if present so HTTP/WS
// User-Agent stays consistent with the browser session that minted the cookie.
export function resolveUserAgent(cookies, explicitUa = "", platform = process.platform) {
  if (explicitUa && !explicitUa.includes("HeadlessChrome")) return explicitUa
  const { osToken } = platformInfo(platform)
  const ver = chromeVersionFromCookies(cookies)
  return `Mozilla/5.0 (${osToken}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${ver} Safari/537.36`
}

// Build realistic browser Client Hints + Fetch Metadata headers matching the
// session's Chrome version and OS platform.
export function browserFetchHeaders(cookies, { sameOrigin = true, platform = process.platform } = {}) {
  const { chPlatform } = platformInfo(platform)
  const ver = chromeVersionFromCookies(cookies)
  const major = ver.split(".")[0] || "135"
  return {
    "User-Agent": resolveUserAgent(cookies, "", platform),
    "Sec-Ch-Ua": `"Google Chrome";v="${major}", "Chromium";v="${major}", "Not_A Brand";v="24"`,
    "Sec-Ch-Ua-Mobile": "?0",
    "Sec-Ch-Ua-Platform": chPlatform,
    "Sec-Fetch-Dest": "empty",
    "Sec-Fetch-Mode": "cors",
    "Sec-Fetch-Site": sameOrigin ? "same-origin" : "same-site",
  }
}

export function parseCookieHeader(raw) {
  const out = {}
  const cleaned = String(raw ?? "")
    .trim()
    .replace(/^cookie\s*:\s*/i, "")
  for (const part of cleaned.split(";")) {
    const idx = part.indexOf("=")
    if (idx <= 0) continue
    const name = part.slice(0, idx).trim()
    const value = part.slice(idx + 1).trim()
    if (name) out[name] = value
  }
  return out
}

export function serializeCookies(cookies) {
  if (!cookies || typeof cookies !== "object") return ""
  return Object.entries(cookies)
    .filter(([k, v]) => k && v !== undefined && v !== null && v !== "")
    .map(([k, v]) => `${k}=${v}`)
    .join("; ")
}

export function mergeSetCookies(baseCookies, setCookieHeaders = []) {
  const next = { ...(baseCookies ?? {}) }
  let changed = false
  let nexpMaxAge = 0
  let expMaxAge = 0

  for (const line of setCookieHeaders) {
    if (typeof line !== "string" || !line.trim()) continue
    const segments = line.split(";").map((s) => s.trim())
    const first = segments[0] ?? ""
    const eq = first.indexOf("=")
    if (eq <= 0) continue
    const name = first.slice(0, eq).trim()
    const value = first.slice(eq + 1).trim()

    let maxAge = null
    let expiresAt = null
    for (const seg of segments.slice(1)) {
      const [k, ...rest] = seg.split("=")
      const attr = k.trim().toLowerCase()
      const attrVal = rest.join("=").trim()
      if (attr === "max-age") {
        const n = Number(attrVal)
        if (Number.isFinite(n)) maxAge = n
      } else if (attr === "expires") {
        const ts = Date.parse(attrVal)
        if (Number.isFinite(ts)) expiresAt = ts
      }
    }

    const deleted =
      value === "" ||
      value === "deleted" ||
      (maxAge !== null && maxAge <= 0) ||
      (expiresAt !== null && expiresAt <= Date.now() - 60_000)

    if (deleted) {
      if (name in next) {
        delete next[name]
        changed = true
      }
      continue
    }

    if (next[name] !== value) {
      next[name] = value
      changed = true
    }
    if (name === "nexp") {
      nexpMaxAge = maxAge && maxAge > 0 ? maxAge : Number(value) || 0
    } else if (name === "exp") {
      expMaxAge = maxAge && maxAge > 0 ? maxAge : Number(value) || 0
    }
  }

  return { cookies: next, changed, nexpMaxAge, expMaxAge }
}

export function computeExpiresAt(cookies, { nexpMaxAge = 0, expMaxAge = 0 } = {}) {
  // WPS sets nexp=129600 (36h refresh window) and exp=259200 (72h hard window)
  const sec =
    (nexpMaxAge > 0 ? nexpMaxAge : 0) ||
    Number(cookies?.nexp) ||
    (expMaxAge > 0 ? Math.floor(expMaxAge / 2) : 0) ||
    (Number(cookies?.exp) ? Math.floor(Number(cookies.exp) / 2) : 0) ||
    24 * 3600
  return Date.now() + Math.max(3600, sec) * 1000
}

export function profileRoot(env = process.env, platform = process.platform) {
  if (env.WPS_LINGXI_PROFILE) return env.WPS_LINGXI_PROFILE
  if (platform === "win32") return join(env.LOCALAPPDATA || env.APPDATA || tmpdir(), "magpie", "wps-lingxi-browser")
  return join(env.XDG_CONFIG_HOME || join(env.HOME || tmpdir(), ".config"), "magpie", "wps-lingxi-browser")
}

export function findBrowser(platform = process.platform, env = process.env) {
  if (env.WPS_LINGXI_BROWSER && existsSync(env.WPS_LINGXI_BROWSER)) return env.WPS_LINGXI_BROWSER
  const home = env.HOME || ""
  const candidates =
    platform === "darwin"
      ? [
          "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
          join(home, "Applications/Google Chrome.app/Contents/MacOS/Google Chrome"),
          "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
          "/Applications/Chromium.app/Contents/MacOS/Chromium",
          "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
        ]
      : platform === "win32"
        ? [
            join(env.PROGRAMFILES || "", "Google/Chrome/Application/chrome.exe"),
            join(env["PROGRAMFILES(X86)"] || "", "Google/Chrome/Application/chrome.exe"),
            join(env.LOCALAPPDATA || "", "Google/Chrome/Application/chrome.exe"),
            join(env.PROGRAMFILES || "", "Microsoft/Edge/Application/msedge.exe"),
            join(env["PROGRAMFILES(X86)"] || "", "Microsoft/Edge/Application/msedge.exe"),
          ]
        : [
            "/usr/bin/google-chrome",
            "/usr/bin/google-chrome-stable",
            "/usr/bin/chromium",
            "/usr/bin/chromium-browser",
            "/snap/bin/chromium",
            "/usr/bin/microsoft-edge",
          ]
  return candidates.find((p) => p && existsSync(p)) ?? ""
}

export function browserArgs(profile, port, url, { headless = false } = {}) {
  return [
    `--user-data-dir=${profile}`,
    `--remote-debugging-port=${port}`,
    "--remote-debugging-address=127.0.0.1",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-sync",
    "--disable-default-apps",
    "--disable-background-mode",
    ...(headless ? ["--headless=new"] : ["--new-window"]),
    url,
  ]
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = createServer()
    s.on("error", reject)
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address()
      s.close(() => resolve(port))
    })
  })
}

function domainRank(domain) {
  const d = String(domain ?? "").replace(/^\./, "").toLowerCase()
  if (d === "wps.cn" || d === "account.wps.cn") return 1
  if (d === "kdocs.cn") return 2
  if (d === "account.kdocs.cn") return 3
  if (d === "lingxi.kdocs.cn") return 4
  return 0
}

export function extractLingxiCookies(cdpCookieList) {
  const relevant = (cdpCookieList ?? [])
    .filter((c) => {
      const rank = domainRank(c?.domain)
      if (!rank) return false
      const p = c?.path ?? "/"
      return p === "/" && typeof c?.name === "string" && typeof c?.value === "string" && c.value !== ""
    })
    .sort((a, b) => domainRank(a.domain) - domainRank(b.domain))

  const out = {}
  for (const c of relevant) out[c.name] = c.value
  return out
}

export function hasSessionCookies(cookies) {
  return Boolean(cookies?.wps_sid)
}

async function cdp(port, method, params = {}, timeout = 3500) {
  const v = await fetch(`http://127.0.0.1:${port}/json/version`, {
    signal: AbortSignal.timeout(1500),
  }).then((r) => r.json())
  const wsUrl = v?.webSocketDebuggerUrl
  if (!wsUrl) throw new Error("DevTools endpoint unavailable")

  const { connectWebSocket } = await import("./ws.mjs")
  const ws = await connectWebSocket(wsUrl, { connectTimeoutMs: timeout })
  return await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.close()
      reject(new Error("DevTools command timed out"))
    }, timeout)

    ws.on("error", (err) => {
      clearTimeout(timer)
      ws.close()
      reject(err)
    })
    ws.on("message", ({ data }) => {
      let msg
      try {
        msg = JSON.parse(String(data))
      } catch {
        return
      }
      if (msg.id !== 1) return
      clearTimeout(timer)
      ws.close()
      if (msg.error) reject(new Error(msg.error.message || `${method} failed`))
      else resolve(msg.result)
    })

    ws.send(JSON.stringify({ id: 1, method, params }))
  })
}

function waitExit(child, ms) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve()
  return new Promise((r) => {
    const t = setTimeout(r, ms)
    child.once("exit", () => {
      clearTimeout(t)
      r()
    })
  })
}

const sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? Object.assign(new Error("aborted"), { name: "AbortError" }))
    const onAbort = () => {
      clearTimeout(t)
      reject(signal.reason ?? Object.assign(new Error("aborted"), { name: "AbortError" }))
    }
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    signal?.addEventListener("abort", onAbort, { once: true })
  })

export async function openBrowser(profile, url, { headless = false, browser = findBrowser() } = {}) {
  if (!browser) {
    throw Object.assign(
      new Error("未找到本机 Chrome / Edge / Chromium / Brave 浏览器；可使用「粘贴 Cookie 登录」或设置 WPS_LINGXI_BROWSER。"),
      { code: "browser_missing" },
    )
  }
  mkdirSync(profile, { recursive: true, mode: 0o700 })
  try {
    chmodSync(profile, 0o700)
  } catch {}

  const port = await freePort()
  const child = spawn(browser, browserArgs(profile, port, url, { headless }), {
    stdio: "ignore",
    detached: false,
  })
  let exited = false
  child.once("error", () => (exited = true))
  child.once("exit", () => (exited = true))

  return {
    get exited() {
      return exited
    },
    async cookies() {
      const r = await cdp(port, "Storage.getCookies")
      return extractLingxiCookies(r?.cookies)
    },
    async pages() {
      const list = await fetch(`http://127.0.0.1:${port}/json/list`, {
        signal: AbortSignal.timeout(1500),
      }).then((r) => r.json())
      return (Array.isArray(list) ? list : [])
        .filter((t) => t?.type === "page" && typeof t.url === "string")
        .map((t) => t.url)
    },
    async close() {
      if (!exited) {
        try { child.kill("SIGTERM") } catch {}
        await waitExit(child, 2000)
      }
      if (!exited) {
        try { child.kill("SIGKILL") } catch {}
        await waitExit(child, 1000)
      }
    },
  }
}

export function onLingxi(urls) {
  return (urls ?? []).some((u) => {
    try {
      const x = new URL(u)
      return x.protocol === "https:" && x.hostname === "lingxi.kdocs.cn"
    } catch {
      return false
    }
  })
}

export async function signIn(
  profile,
  {
    timeout = 5 * 60_000,
    poll = 1000,
    settle = 1800,
    recheck = 4000,
    ready = async () => true,
    opener = openBrowser,
    signal,
  } = {},
) {
  const b = await opener(profile, SIGN_IN_URL)
  let session = null
  let reachedLingxi = false
  let checkedAt = -Infinity
  let seenPage = false
  let emptyCount = 0
  let lastError = ""

  const check = async (c) => {
    checkedAt = Date.now()
    try {
      const info = await ready(c)
      if (info) return { cookies: c, ready: info }
      lastError = ""
    } catch (e) {
      lastError = String(e?.message ?? e)
    }
    return null
  }

  try {
    const end = Date.now() + timeout
    while (Date.now() < end && !b.exited) {
      if (signal?.aborted) break
      const c = await b.cookies().catch(() => null)
      const pages = b.pages ? await b.pages().catch(() => null) : undefined
      if (pages) {
        if (pages.length) {
          seenPage = true
          emptyCount = 0
        } else if (seenPage && ++emptyCount >= 2) {
          break
        }
      }

      if (c && hasSessionCookies(c)) {
        session = c
        if (pages === undefined || onLingxi(pages)) {
          if (!reachedLingxi) {
            reachedLingxi = true
            await sleep(settle, signal)
          }
          if (Date.now() - checkedAt >= recheck) {
            const latest = (await b.cookies().catch(() => null)) ?? c
            if (hasSessionCookies(latest)) session = latest
            const ok = await check(session)
            if (ok) return ok
          }
        }
      }
      await sleep(poll, signal)
    }

    if (!session) {
      return { state: "none", closed: b.exited || (seenPage && emptyCount >= 2) }
    }
    const last = await b.cookies().catch(() => null)
    if (last && hasSessionCookies(last)) session = last
    const ok = await check(session)
    if (ok) return ok
    return reachedLingxi ? { state: "refused", error: lastError } : { state: "away", error: lastError }
  } finally {
    await b.close()
  }
}

// Pure-HTTP cookie renewal using WPS Passport's official refresh_token endpoint:
// POST https://account.kdocs.cn/passport/secure/api/grant_token
export async function renewByHttp(cookies, fetchImpl = globalThis.fetch) {
  if (!cookies || (!cookies.kso_sid && !cookies.wps_sid)) return null
  let jar = { _ku: "1", ...cookies }
  let nexpMaxAge = 0
  let expMaxAge = 0
  let anyChanged = false

  const sameSiteHints = browserFetchHeaders(jar, { sameOrigin: false })
  const sameOriginHints = browserFetchHeaders(jar, { sameOrigin: true })
  // Step 1: Exchange kso_sid + cv via WPS Passport grant_token
  if (jar.kso_sid) {
    try {
      const res = await fetchImpl("https://account.kdocs.cn/passport/secure/api/grant_token", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/plain, */*",
          Origin: "https://lingxi.kdocs.cn",
          Referer: "https://lingxi.kdocs.cn/",
          ...sameSiteHints,
          Cookie: serializeCookies(jar),
        },
        body: JSON.stringify({ grant_type: "refresh_token" }),
        redirect: "manual",
        signal: AbortSignal.timeout(12_000),
      })
      const sc = res.headers.getSetCookie?.() ?? []
      if (sc.length) {
        const m = mergeSetCookies(jar, sc)
        jar = m.cookies
        anyChanged ||= m.changed
        if (m.nexpMaxAge) nexpMaxAge = m.nexpMaxAge
        if (m.expMaxAge) expMaxAge = m.expMaxAge
      }
    } catch {}
  }

  // Step 2: Check auth status & pick up any updated Set-Cookie headers
  try {
    const checkRes = await fetchImpl("https://account.kdocs.cn/p/auth/check", {
      method: "POST",
      headers: {
        Accept: "application/json, text/plain, */*",
        Origin: "https://lingxi.kdocs.cn",
        Referer: "https://lingxi.kdocs.cn/",
        ...sameSiteHints,
        Cookie: serializeCookies(jar),
      },
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
    })
    const sc = checkRes.headers.getSetCookie?.() ?? []
    if (sc.length) {
      const m = mergeSetCookies(jar, sc)
      jar = m.cookies
      anyChanged ||= m.changed
      if (m.nexpMaxAge) nexpMaxAge = m.nexpMaxAge
      if (m.expMaxAge) expMaxAge = m.expMaxAge
    }
    if (!checkRes.ok) return null
    const info = await checkRes.json().catch(() => null)
    if (info?.result !== "ok" || !info?.userid) return null

    // Touch lingxi.kdocs.cn once so any service-side cookie rotation is captured too
    try {
      const pRes = await fetchImpl("https://lingxi.kdocs.cn/api/aioffice/v1/cowork/profile", {
        headers: {
          Accept: "application/json",
          Origin: "https://lingxi.kdocs.cn",
          Referer: "https://lingxi.kdocs.cn/",
          ...sameOriginHints,
          Cookie: serializeCookies(jar),
        },
        redirect: "manual",
        signal: AbortSignal.timeout(8_000),
      })
      const pSc = pRes.headers.getSetCookie?.() ?? []
      if (pSc.length) {
        const m = mergeSetCookies(jar, pSc)
        jar = m.cookies
        anyChanged ||= m.changed
      }
    } catch {}

    return {
      cookies: jar,
      changed: anyChanged,
      expires: computeExpiresAt(jar, { nexpMaxAge, expMaxAge }),
      user: info,
    }
  } catch {
    return null
  }
}

// Headless browser fallback renewal on the saved isolated profile
export async function renewByBrowser(
  profile,
  { before = {}, timeout = 22_000, poll = 800, ready = async () => true, opener = openBrowser } = {},
) {
  if (!profile || profile === HTTP_REFRESH_MARKER || !existsSync(profile)) return null
  const b = await opener(profile, SIGN_IN_URL, { headless: true })
  try {
    const end = Date.now() + timeout
    let best = null
    while (Date.now() < end && !b.exited) {
      const c = await b.cookies().catch(() => null)
      const pages = b.pages ? await b.pages().catch(() => null) : undefined
      if (c && hasSessionCookies(c)) {
        best = c
        const rotated = c.wps_sid !== before.wps_sid || c.kso_sid !== before.kso_sid
        if (rotated || (pages && onLingxi(pages))) {
          const ok = await ready(c).catch(() => null)
          if (ok) {
            return {
              cookies: c,
              expires: computeExpiresAt(c),
              user: ok,
            }
          }
        }
      }
      await sleep(poll)
    }
    if (best) {
      const ok = await ready(best).catch(() => null)
      if (ok) return { cookies: best, expires: computeExpiresAt(best), user: ok }
    }
    return null
  } finally {
    await b.close()
  }
}
