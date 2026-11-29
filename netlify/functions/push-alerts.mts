import type { Context } from "@netlify/functions"
import { requireUser } from "../../lib/auth.mts"
import { VAPID_PUBLIC_KEY, configurePush, evaluate, readGovee, selectAsUser, sendPush, type Humidor, type Subscription } from "../../lib/drift.mts"

// GET  -> { publicKey }                         (the key a phone needs to subscribe)
// POST {action:"test"}  -> sends a test notification to this user's devices
// POST {action:"check"} -> reads this user's sensors now and sends the current status
export default async (req: Request, _context: Context) => {
  if (req.method === "GET") return Response.json({ publicKey: VAPID_PUBLIC_KEY, ready: Boolean(Netlify.env.get("HV_CRON_SECRET")) })

  const auth = await requireUser(req)
  if ("response" in auth) return auth.response
  const authHeader = req.headers.get("authorization")!

  let body: { action?: string } = {}
  try { body = await req.json() } catch { /* empty body */ }

  try {
    await configurePush()
    const subs: Subscription[] = await selectAsUser("hv_push_subscriptions", "select=endpoint,p256dh,auth", authHeader)
    if (!subs.length) return Response.json({ error: "Alerts aren't turned on for any device yet. Tap \"Turn on alerts\" first." }, { status: 400 })

    if (body.action === "check") {
      const apiKey = Netlify.env.get("GOVEE_API_KEY")
      if (!apiKey) return Response.json({ error: "GOVEE_API_KEY is not set." }, { status: 503 })
      const humidors: Humidor[] = await selectAsUser("hv_humidors",
        "select=user_id,id,name,min_rh,max_rh,min_temp,max_temp,govee_sku,govee_device_id,alerts_enabled&govee_device_id=neq.&order=sort_order", authHeader)
      const lines: string[] = []
      let drifting = 0
      for (const h of humidors) {
        if (!h.govee_device_id) continue
        const r = evaluate(h, await readGovee(apiKey, h.govee_sku || "H5179", h.govee_device_id))
        const muted = (h as Humidor & { alerts_enabled?: boolean }).alerts_enabled === false
        if (r.state === "drift" && !muted) drifting++
        lines.push(muted ? `${r.summary} (alerts off)` : r.summary)
      }
      const res = await sendPush(subs, {
        title: drifting ? `Drift Alert: ${drifting} humidor${drifting === 1 ? "" : "s"} out of range` : "All humidors optimal",
        body: lines.join("\n") || "No humidors have a Govee sensor mapped.",
        tag: "drift-check-now",
      })
      return Response.json({ sent: res.sent, lines })
    }

    const res = await sendPush(subs, { title: "Humidor Vault alerts are on", body: "You'll get a notification here when a humidor drifts out of range.", tag: "test" })
    return Response.json({ sent: res.sent })
  } catch (err) {
    console.error("push-alerts", err)
    return Response.json({ error: (err as Error).message }, { status: 500 })
  }
}
