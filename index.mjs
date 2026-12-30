import {
  ENDPOINTS, FUNDING_URL, KEYS_URL, ORIGIN,
  budgetsOf, dollars, getJson, probeEndpoints, rateOf, readKey, refusesEndpoint, toModel, usd,
} from "./surplus.mjs"

const PROVIDER = "surplus"
const LIST_TTL = 10 * 60_000
const WINDOWS = { day: "每日", week: "每周", month: "每月", total: "总额", lifetime: "总额" }
const SCOPES = { key: "", member: "成员", workspace: "工作区", org: "组织" }

const refused = (message) => Object.assign(new Error(message), { signIn: "expired" })

function checkKind(key) {
  if (key.startsWith("inf_admin_")) throw refused("这是管理 key，不能调用模型。请换成普通的买家 key。")
  if (key.startsWith("si_seller_")) throw refused("这是卖家 key，不能调用模型。请换成买家 key。")
}

const endpointAt = (pathname) =>
  Object.keys(ENDPOINTS).find((name) => pathname === ENDPOINTS[name].path || pathname.startsWith(`${ENDPOINTS[name].path}/`))

export default async function SurplusPlugin({ client }) {
  // The tests' stand-in, on this computer only: a key goes nowhere else.
  const stand = process.env.SURPLUS_TEST_ORIGIN ?? ""
  const origin = /^http:\/\/127\.0\.0\.1:\d+$/.test(stand) ? stand : ORIGIN

  // What requests have shown of each key since Magpie started.
  const seen = new Map()
  const seenOf = (key) => {
    if (!seen.has(key)) seen.set(key, { rates: {} })
    return seen.get(key)
  }

  let market = { at: 0, rows: new Map() }
  async function readMarket(signal) {
    if (Date.now() - market.at < LIST_TTL) return market.rows
    try {
      const { status, body } = await getJson(origin, "/api/markets", "", { signal, timeout: 8000 })
      if (status === 200 && Array.isArray(body?.markets)) {
        market = { at: Date.now(), rows: new Map(body.markets.map((m) => [m?.model, m])) }
      }
    } catch {
      // Prices only: the models are listed without them.
    }
    return market.rows
  }

  // Magpie lists again every minute or so, and each list is close to 1 MB.
  const lists = new Map()
  async function readModels(key, signal, refresh) {
    const kept = lists.get(key)
    if (kept && !refresh && Date.now() - kept.at < LIST_TTL) return kept.rows
    const { status, body } = await getJson(origin, "/v1/models?type=text", key, { signal })
    if (status === 401) throw refused("Surplus 不认这个 key：可能填错、已撤销或已过期。")
    if (status !== 200 || !Array.isArray(body?.data)) throw new Error(`读取 Surplus 模型列表失败（HTTP ${status}）`)
    lists.set(key, { at: Date.now(), rows: body.data })
    return body.data
  }

  const save = (auth, facts) =>
    client.auth.set({ path: { id: PROVIDER }, body: { ...auth, metadata: { ...auth.metadata, ...facts } } })

  /** What a key may call, asked once and kept with it. */
  async function detect(auth, signal) {
    const [found, row] = await Promise.all([probeEndpoints(origin, auth.key, signal), readKey(origin, auth.key, signal)])
    // Nothing answered: ask again the next time rather than keep it.
    if (Object.values(found.endpoints).every((v) => v === "unknown")) return found
    const facts = { endpoints: found.endpoints, limits: found.limits, untrusted: row.untrusted === true }
    const hint = `${auth.key.slice(0, 8)}…${auth.key.slice(-4)}`
    await save(auth, {
      // Magpie names an account by its email.
      email: row.label ? `${row.label} · ${hint}` : hint,
      ...(row.id ? { keyId: row.id } : {}),
      ...facts,
    })
    return facts
  }

  return {
    config: async (cfg) => {
      cfg.provider ??= {}
      cfg.provider[PROVIDER] ??= {
        name: "Surplus",
        npm: ENDPOINTS.chat.npm,
        api: `${origin}/v1`,
        // Send on what the agent wrote, byte for byte.
        passthrough: true,
        models: {},
      }
    },

    provider: {
      id: PROVIDER,
      async models(_provider, { auth, signal, refresh }) {
        if (auth?.type !== "api") return {}
        checkKind(auth.key)
        const [rows, prices] = await Promise.all([readModels(auth.key, signal, refresh), readMarket(signal)])
        const facts = auth.metadata?.endpoints ? auth.metadata : await detect(auth, signal)
        const { endpoints } = facts
        if (Object.values(endpoints).every((v) => v === "no")) {
          throw new Error("这个 key 没有开通 Chat、Responses 或 Messages 端点。请在 Surplus 里修改 key，再点“重新检测端点”。")
        }
        return Object.fromEntries(
          rows.map((row) => toModel(row, prices.get(row?.id), facts, origin)).filter(Boolean).map((m) => [m.id, m])
        )
      },
    },

    auth: {
      provider: PROVIDER,
      keysUrl: KEYS_URL,
      methods: [{ type: "api", label: "Surplus API key", placeholder: "inf_…" }],

      async loader(getAuth) {
        const auth = await getAuth()
        if (auth?.type !== "api") return {}
        const { key } = auth
        const known = { ...auth.metadata?.endpoints }
        return {
          baseURL: `${origin}/v1`,
          apiKey: key,
          async fetch(input, init) {
            const url = new URL(typeof input === "string" ? input : input.url ?? input)
            // Surplus keeps the Messages API under a path of its own.
            if (url.pathname.startsWith("/v1/messages")) url.pathname = `/anthropic${url.pathname}`
            const name = endpointAt(url.pathname)
            if (known[name] === "no") {
              const message = `This Surplus key is not allowed to use the ${ENDPOINTS[name].label} endpoint.`
              return Response.json(
                name === "messages"
                  ? { type: "error", error: { type: "permission_error", message } }
                  : { error: { type: "authentication_error", code: "endpoint_not_in_key_scope", message } },
                { status: 403 }
              )
            }
            const headers = new Headers(init?.headers)
            headers.delete("x-api-key")
            headers.set("authorization", `Bearer ${key}`)
            const res = await fetch(url, { ...init, headers })

            const rate = rateOf(res.headers)
            if (name && rate) seenOf(key).rates[name] = rate
            if (res.ok) seenOf(key).budget = undefined
            if (res.status !== 402 && res.status !== 403) return res

            // An error is short and is never streamed. The agent gets it unchanged.
            const text = await res.text()
            let body
            try {
              body = JSON.parse(text)
            } catch {}
            if (body?.error?.code === "budget_exceeded") seenOf(key).budget = body.error.detail
            if (name && refusesEndpoint(res.status, body)) {
              known[name] = "no"
              const now = await getAuth()
              if (now?.key === key) await save(now, { endpoints: { ...now.metadata?.endpoints, [name]: "no" } })
            }
            const kept = new Headers(res.headers)
            kept.delete("content-encoding")
            kept.delete("content-length")
            return new Response(text, { status: res.status, headers: kept })
          },
        }
      },

      async usage(getAuth, _provider, { signal } = {}) {
        const auth = await getAuth()
        if (auth?.type !== "api") return {}
        const { key } = auth
        checkKind(key)
        const facts = auth.metadata ?? {}
        const read = (path) => getJson(origin, path, key, { signal }).catch(() => ({ status: 0 }))
        const [money, spend] = await Promise.all([read("/v1/payments/balance"), read("/v1/budgets/spend")])
        if (money.status === 401) return { error: "Surplus 不认这个 key，请重新填写。", signIn: "expired" }

        const windows = []
        const note = (name, display) => windows.push({ name, display, aside: true })

        const balance = money.status === 200 ? dollars(money.body?.credit_balance_usdc) : undefined
        // Words, not an amount: Magpie adds the accounts' amounts up, and the
        // keys of one Surplus account share one balance.
        note("账户余额（共用）", balance !== undefined ? usd(balance) : money.status === 403 ? "这个 key 无权读取" : "暂时读不到")

        const budgets = spend.status === 200 ? budgetsOf(spend.body, facts.keyId) : []
        const hit = seen.get(key)?.budget
        if (!budgets.length && dollars(hit?.limit_micro) > 0 && !(new Date(hit.resets_at) <= new Date())) {
          budgets.push({ scope: "key", window: hit.window, limit: dollars(hit.limit_micro), spent: dollars(hit.spent_micro), resetsAt: hit.resets_at })
        }
        for (const b of budgets) {
          const name = `${SCOPES[b.scope] ?? ""}预算（${WINDOWS[b.window] ?? b.window ?? "总额"}）`
          const display = `${b.spent === undefined ? "?" : usd(b.spent)} / ${usd(b.limit)}`
          // Shared by several keys, as the balance is.
          if (b.scope !== "key") {
            note(name, display)
            continue
          }
          windows.push({
            name,
            ...(b.spent === undefined ? {} : { used: (b.spent / b.limit) * 100, amount: b.spent }),
            limit: b.limit,
            unit: "USD",
            display,
            resetsAt: b.resetsAt,
          })
        }
        if (!budgets.length) note("预算", spend.status === 200 ? "未设置" : spend.status === 403 ? "这个 key 无权读取" : "暂时读不到")

        const marks = { yes: "✓", open: "✓", no: "✗" }
        const endpoints = facts.endpoints ?? {}
        note("端点", Object.keys(ENDPOINTS).map((n) => `${ENDPOINTS[n].label} ${marks[endpoints[n]] ?? "?"}`).join(" · "))

        const rates = seen.get(key)?.rates ?? {}
        const limits = Object.keys(ENDPOINTS).flatMap((n) => {
          const live = rates[n]
          const limit = live?.limit ?? facts.limits?.[n]
          if (!limit || endpoints[n] === "no") return []
          const left = live?.remaining !== undefined && live.reset * 1000 > Date.now() ? `剩 ${live.remaining} / ` : ""
          return [`${ENDPOINTS[n].label} ${left}${limit}`]
        })
        note("限频（次/分钟）", limits.length ? limits.join(" · ") : "调用一次后显示")

        return {
          kind: "balance",
          windows,
          actions: [
            { id: "recheck", label: "Check endpoints again", labels: { zh: "重新检测端点" } },
            { id: "top-up", label: "Top up", labels: { zh: "充值" } },
          ],
        }
      },

      async action(getAuth, _provider, { id, signal } = {}) {
        if (id === "top-up") return { url: FUNDING_URL }
        const auth = await getAuth()
        checkKind(auth.key)
        const { endpoints } = await detect(auth, signal)
        const allowed = Object.keys(ENDPOINTS).filter((n) => endpoints[n] === "yes" || endpoints[n] === "open")
        if (!allowed.length && !Object.values(endpoints).includes("no")) throw new Error("Surplus 没有给出可用的回答，请稍后再试。")
        const names = allowed.map((n) => ENDPOINTS[n].label).join(", ")
        return { message: `Allowed: ${names || "none"}`, messages: { zh: `可用端点：${names || "无"}` } }
      },
    },
  }
}
