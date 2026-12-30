// What the plugin knows of Surplus's API. Nothing here touches a prompt or
// an answer.

export const ORIGIN = "https://api.surplusintelligence.ai"
export const KEYS_URL = "https://www.surplusintelligence.ai/app/buy/keys"
export const FUNDING_URL = "https://www.surplusintelligence.ai/app/buy/funding"

/** The text endpoints a key may be scoped to, and the SDK Magpie knows each by. */
export const ENDPOINTS = {
  chat: { label: "Chat", path: "/v1/chat/completions", npm: "@ai-sdk/openai-compatible" },
  responses: { label: "Responses", path: "/v1/responses", npm: "@ai-sdk/openai" },
  messages: { label: "Messages", path: "/anthropic/v1/messages", npm: "@ai-sdk/anthropic" },
}

const NAMES = Object.keys(ENDPOINTS)
const TIMEOUT = 10_000

const bearer = (key) => ({ authorization: `Bearer ${key}` })

const within = (signal, ms = TIMEOUT) =>
  signal ? AbortSignal.any([signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms)

const parse = (text) => {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

export async function getJson(origin, path, key, { signal, timeout } = {}) {
  const res = await fetch(origin + path, { headers: key ? bearer(key) : {}, signal: within(signal, timeout) })
  return { status: res.status, body: parse(await res.text()) }
}

/** Micro-dollars, sent as a string or a number, in dollars. Undefined when not said. */
export function dollars(micro) {
  if (micro === undefined || micro === null || micro === "") return undefined
  const n = Number(micro)
  return Number.isFinite(n) ? n / 1e6 : undefined
}

export const usd = (n) => `$${n.toFixed(n !== 0 && Math.abs(n) < 0.01 ? 4 : 2)}`

/** Whether an error says the key's scope leaves the endpoint out. */
export function refusesEndpoint(status, body) {
  if (status !== 403) return false
  const e = body?.error ?? {}
  // Messages answers in Anthropic's shape, which carries no code.
  return e.code === "endpoint_not_in_key_scope" || (!e.code && /endpoint/i.test(e.message ?? "") && /scope/i.test(e.message ?? ""))
}

export function rateOf(headers) {
  const read = (name) => {
    const v = headers.get(name)
    return v === null || v === "" || !Number.isFinite(Number(v)) ? undefined : Number(v)
  }
  const limit = read("x-ratelimit-limit")
  return limit === undefined
    ? undefined
    : { limit, remaining: read("x-ratelimit-remaining"), reset: read("x-ratelimit-reset") }
}

/**
 * Which endpoints a key may call, asked with an empty request, which names no
 * model and so can never be served or charged.
 *
 * "no": refused by the key's scope. "yes": let through by a key that is refused
 * elsewhere, so the scope is known to be checked first. "open": not refused, on
 * a key that is refused nowhere. "unknown": no usable answer.
 */
export async function probeEndpoints(origin, key, signal) {
  const asked = await Promise.all(
    NAMES.map(async (name) => {
      try {
        const res = await fetch(origin + ENDPOINTS[name].path, {
          method: "POST",
          headers: { ...bearer(key), "content-type": "application/json", "anthropic-version": "2023-06-01" },
          body: "{}",
          signal: within(signal),
        })
        const body = parse(await res.text())
        const said = refusesEndpoint(res.status, body) ? "no" : res.status === 400 || res.status === 422 ? "open" : "unknown"
        return [name, said, rateOf(res.headers)?.limit]
      } catch {
        return [name, "unknown"]
      }
    })
  )
  const scoped = asked.some(([, said]) => said === "no")
  return {
    endpoints: Object.fromEntries(asked.map(([name, said]) => [name, said === "open" && scoped ? "yes" : said])),
    limits: Object.fromEntries(asked.filter(([, , limit]) => limit).map(([name, , limit]) => [name, limit])),
  }
}

/** The key's own row in the account's key list, and whether it may use untrusted sellers. */
export async function readKey(origin, key, signal) {
  try {
    const { status, body } = await getJson(origin, "/v1/buyer/keys", key, { signal })
    const items = status === 200 && Array.isArray(body?.items) ? body.items : []
    const row = items.find((k) => typeof k?.key_prefix === "string" && k.key_prefix.length >= 8 && key.startsWith(k.key_prefix))
    if (!row) return {}
    const kept = await getJson(origin, `/v1/buyer/keys/${row.id}/preferences`, key, { signal }).catch(() => undefined)
    return { id: row.id, label: row.label ?? row.name, untrusted: kept?.body?.preferences?.allow_untrusted === true }
  } catch {
    return {}
  }
}

/** Every budget a reading names, whatever it is wrapped in. */
export function budgetsOf(body, keyId) {
  const out = []
  const walk = (v) => {
    if (!v || typeof v !== "object") return
    if (typeof v.budget_ref === "string" && Array.isArray(v.windows)) {
      const [scope, id] = v.budget_ref.split("#")
      // Another key's budget is not this one's.
      if (scope === "key" && id !== keyId) return
      for (const w of v.windows) {
        const limit = dollars(w?.limit_micro)
        if (limit > 0) out.push({ scope, window: w.window, limit, spent: dollars(w.spent_micro), resetsAt: w.resets_at })
      }
      return
    }
    for (const x of Array.isArray(v) ? v : Object.values(v)) walk(x)
  }
  walk(body)
  return out
}

/** The protocols a model is offered on, the one its family is native to first. */
export function protocolsFor(id, endpoints = {}) {
  const native = /^claude/i.test(id) ? "messages" : /^(gpt-|o\d|codex)/i.test(id) ? "responses" : "chat"
  return [native, ...NAMES.filter((n) => n !== native)].filter((n) => endpoints[n] !== "no").map((n) => ENDPOINTS[n].npm)
}

const perMillion = (v) => (Number(v) > 0 ? Number(v) * 1e6 : 0)

/** A row of /v1/models as Magpie takes it. Undefined for anything but a text model. */
export function toModel(row, market, { endpoints, untrusted }, origin) {
  const gives = row?.architecture?.output_modalities
  if (typeof row?.id !== "string" || !Array.isArray(gives) || gives.length !== 1 || gives[0] !== "text") return undefined
  const [npm, ...also] = protocolsFor(row.id, endpoints)
  if (!npm) return undefined
  const takes = row.architecture.input_modalities ?? ["text"]
  const params = row.supported_parameters ?? []
  const features = row.supported_features ?? []
  const context = Number(row.context_length) || 0
  // The best offer the key may be routed to. The reference price stands in for
  // a model that has none.
  const best = untrusted ? "best" : "best_trusted"
  const price = (field, reference) => dollars(market?.[`${best}_${field}_per_1m`]) ?? perMillion(row.pricing?.[reference])
  const efforts = (row.reasoning?.supported_efforts ?? []).filter((e) => typeof e === "string")
  return {
    id: row.id,
    name: typeof row.name === "string" && row.name ? row.name.replace(/^[^:]{1,30}: /, "") : row.id,
    api: { id: row.id, url: `${origin}/v1`, npm },
    also,
    limit: { context, output: Number(row.top_provider?.max_completion_tokens) || 0 },
    capabilities: {
      temperature: params.includes("temperature"),
      reasoning: Boolean(row.reasoning) || params.includes("reasoning"),
      toolcall: params.includes("tools"),
      attachment: takes.includes("image"),
      input: { text: true, image: takes.includes("image") || features.includes("vision"), audio: takes.includes("audio"), video: takes.includes("video"), pdf: takes.includes("file") },
      output: { text: true },
    },
    cost: {
      input: price("input", "prompt"),
      output: price("output", "completion"),
      cache: { read: price("cache_read", "input_cache_read"), write: price("cache_write", "input_cache_write") },
    },
    variants: Object.fromEntries(efforts.map((e) => [e, {}])),
    status: "active",
  }
}
