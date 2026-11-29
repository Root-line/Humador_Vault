// Shared helpers for the daily drift check and the "send test alert" button.
import webpush from "web-push"

const GOVEE = "https://openapi.api.govee.com/router/api/v1"

export type Humidor = {
  user_id: string; id: string; name: string
  min_rh: number | string | null; max_rh: number | string | null
  min_temp: number | string | null; max_temp: number | string | null
  govee_sku: string | null; govee_device_id: string | null
  alert_state?: string | null
}
export type Subscription = { user_id?: string; endpoint: string; p256dh: string; auth: string }
export type Reading = { humidity: number | null; temperatureF: number | null; error?: string }

export function supabaseEnv() {
  const url = (Netlify.env.get("SUPABASE_URL") || "").replace(/\/$/, "")
  const anon = Netlify.env.get("SUPABASE_ANON_KEY") || ""
  if (!url || !anon) throw new Error("SUPABASE_URL / SUPABASE_ANON_KEY are not set.")
  return { url, anon }
}

export async function rpc(name: string, args: Record<string, unknown>) {
  const { url, anon } = supabaseEnv()
  const res = await fetch(`${url}/rest/v1/rpc/${name}`, {
    method: "POST",
    headers: { apikey: anon, Authorization: `Bearer ${anon}`, "Content-Type": "application/json" },
    body: JSON.stringify(args),
  })
  const text = await res.text()
  if (!res.ok) throw new Error(`Supabase ${name}: ${res.status} ${text.slice(0, 200)}`)
  return text ? JSON.parse(text) : null
}

// Reads rows as the signed-in user (row level security limits them to that user).
export async function selectAsUser(table: string, query: string, authHeader: string) {
  const { url, anon } = supabaseEnv()
  const res = await fetch(`${url}/rest/v1/${table}?${query}`, { headers: { apikey: anon, Authorization: authHeader } })
  if (!res.ok) throw new Error(`Supabase ${table}: ${res.status}`)
  return res.json()
}

export async function readGovee(apiKey: string, sku: string, device: string): Promise<Reading> {
  try {
    const res = await fetch(`${GOVEE}/device/state`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Govee-API-Key": apiKey },
      body: JSON.stringify({ requestId: crypto.randomUUID(), payload: { sku, device } }),
    })
    const json = await res.json().catch(() => ({}))
    if (!res.ok || (json.code && json.code !== 200)) throw new Error(json.message || json.msg || `Govee HTTP ${res.status}`)
    const caps: Array<{ instance?: string; state?: { value?: unknown } }> = json.payload?.capabilities || []
    const read = (name: string) => {
      const v = caps.find(c => c.instance === name)?.state?.value
      return typeof v === "number" ? v : typeof v === "string" && v !== "" ? Number(v) : null
    }
    let temp = read("sensorTemperature")
    const humidity = read("sensorHumidity")
    if (temp !== null && temp < 45) temp = temp * 9 / 5 + 32
    return {
      temperatureF: temp !== null ? Math.round(temp * 10) / 10 : null,
      humidity: humidity !== null ? Math.round(humidity * 10) / 10 : null,
    }
  } catch (err) {
    return { humidity: null, temperatureF: null, error: (err as Error).message }
  }
}

const n = (v: unknown) => (v === null || v === undefined || v === "" ? null : Number(v))

// Returns "ok", "drift" or "unknown" (no reading), plus a plain-language summary.
export function evaluate(h: Humidor, r: Reading) {
  if (r.error || r.humidity === null || r.temperatureF === null) {
    return { state: "unknown", summary: `${h.name}: couldn't read the sensor${r.error ? ` (${r.error})` : ""}.` }
  }
  const problems: string[] = []
  const minRh = n(h.min_rh), maxRh = n(h.max_rh), minT = n(h.min_temp), maxT = n(h.max_temp)
  if (minRh !== null && r.humidity < minRh) problems.push(`humidity ${r.humidity}% (below ${minRh}%)`)
  if (maxRh !== null && r.humidity > maxRh) problems.push(`humidity ${r.humidity}% (above ${maxRh}%)`)
  if (minT !== null && r.temperatureF < minT) problems.push(`temp ${r.temperatureF}°F (below ${minT}°F)`)
  if (maxT !== null && r.temperatureF > maxT) problems.push(`temp ${r.temperatureF}°F (above ${maxT}°F)`)
  if (problems.length) return { state: "drift", summary: `${h.name}: ${problems.join(", ")}.` }
  return { state: "ok", summary: `${h.name}: optimal at ${r.humidity}% and ${r.temperatureF}°F.` }
}

// Public half of the notification key pair (safe to share; phones use it to subscribe).
export const VAPID_PUBLIC_KEY = "BPOuUXGsJEamhQr39qSqvA1qYfBTc3MchCeWORxp1W838WAer3sEkkEdUPNwSMmKJoI2rSq2FbrzGlZk77DVnGM"

export function cronSecret() {
  const secret = Netlify.env.get("HV_CRON_SECRET")
  if (!secret) throw new Error("Phone alerts need the HV_CRON_SECRET setting in Netlify (Settings → Phone Alerts has the steps).")
  return secret
}

// The private half lives in the database (hv_private_config), unlocked by HV_CRON_SECRET.
export async function configurePush(secret = cronSecret()) {
  const priv = await rpc("hv_cron_vapid", { p_secret: secret })
  if (!priv) throw new Error("Notification key is missing from the database.")
  webpush.setVapidDetails("mailto:jameswalls7@gmail.com", VAPID_PUBLIC_KEY, priv)
}

// Sends one notification to each subscription. Returns endpoints that are gone (expired/unsubscribed).
export async function sendPush(subs: Subscription[], payload: { title: string; body: string; tag?: string }) {
  const gone: string[] = []
  let sent = 0
  await Promise.all(subs.map(async s => {
    try {
      await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, JSON.stringify(payload), { TTL: 60 * 60 * 12 })
      sent++
    } catch (err) {
      const code = (err as { statusCode?: number }).statusCode
      if (code === 404 || code === 410) gone.push(s.endpoint)
      else console.error("Push failed", code, (err as Error).message)
    }
  }))
  return { sent, gone }
}
