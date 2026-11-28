import type { Context } from "@netlify/functions"
import { requireUser } from "../../lib/auth.mts"

// GET  /.netlify/functions/govee                 -> { configured: boolean }
// POST /.netlify/functions/govee {action:"devices"} -> { devices: [{sku, device, name}] }
// POST /.netlify/functions/govee {action:"state", devices:[{sku, device}]}
//      -> { readings: [{sku, device, temperatureF, humidity, online, error?}] }

const GOVEE = "https://openapi.api.govee.com/router/api/v1"

async function govee(path: string, apiKey: string, init: RequestInit = {}) {
  const res = await fetch(`${GOVEE}${path}`, {
    ...init,
    headers: { "Content-Type": "application/json", "Govee-API-Key": apiKey, ...(init.headers || {}) },
  })
  const json = await res.json().catch(() => ({}))
  if (!res.ok || (json.code && json.code !== 200)) {
    throw new Error(json.message || json.msg || `Govee HTTP ${res.status}`)
  }
  return json
}

function readCapability(caps: Array<{ instance?: string; state?: { value?: unknown } }>, name: string) {
  const cap = (caps || []).find(c => c.instance === name)
  const v = cap?.state?.value
  return typeof v === "number" ? v : typeof v === "string" && v !== "" ? Number(v) : null
}

export default async (req: Request, _context: Context) => {
  const auth = await requireUser(req)
  if ("response" in auth) return auth.response

  const apiKey = Netlify.env.get("GOVEE_API_KEY")
  if (req.method === "GET") return Response.json({ configured: Boolean(apiKey) })
  if (req.method !== "POST") return Response.json({ error: "Use GET or POST." }, { status: 405 })
  if (!apiKey) {
    return Response.json(
      { error: "Govee is not set up yet. Add GOVEE_API_KEY in Netlify environment variables, then redeploy." },
      { status: 503 },
    )
  }

  let body: { action?: string; devices?: Array<{ sku?: string; device?: string }> }
  try {
    body = await req.json()
  } catch {
    return Response.json({ error: "Invalid JSON body." }, { status: 400 })
  }

  try {
    if (body.action === "devices") {
      const json = await govee("/user/devices", apiKey)
      const devices = (json.data || []).map((d: { sku: string; device: string; deviceName?: string }) => ({
        sku: d.sku, device: d.device, name: d.deviceName || d.sku,
      }))
      return Response.json({ devices })
    }

    if (body.action === "state") {
      const list = (body.devices || []).filter(d => d.sku && d.device).slice(0, 12)
      const readings = await Promise.all(list.map(async d => {
        try {
          const json = await govee("/device/state", apiKey, {
            method: "POST",
            body: JSON.stringify({ requestId: crypto.randomUUID(), payload: { sku: d.sku, device: d.device } }),
          })
          const caps = json.payload?.capabilities || []
          let temp = readCapability(caps, "sensorTemperature")
          const humidity = readCapability(caps, "sensorHumidity")
          const onlineCap = (caps as Array<{ instance?: string; state?: { value?: unknown } }>).find(c => c.instance === "online")
          // Govee reports sensor temperature in °F; convert if a device ever reports °C.
          if (temp !== null && temp < 45) temp = temp * 9 / 5 + 32
          return {
            sku: d.sku, device: d.device,
            temperatureF: temp !== null ? Math.round(temp * 10) / 10 : null,
            humidity: humidity !== null ? Math.round(humidity * 10) / 10 : null,
            online: onlineCap ? Boolean(onlineCap.state?.value) : null,
          }
        } catch (err) {
          return { sku: d.sku, device: d.device, error: (err as Error).message }
        }
      }))
      return Response.json({ readings })
    }

    return Response.json({ error: "Unknown action." }, { status: 400 })
  } catch (err) {
    console.error("Govee error", err)
    return Response.json({ error: `Govee: ${(err as Error).message}` }, { status: 502 })
  }
}
