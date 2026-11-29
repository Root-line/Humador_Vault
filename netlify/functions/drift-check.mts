import type { Config } from "@netlify/functions"
import { configurePush, evaluate, readGovee, rpc, sendPush, type Humidor, type Subscription } from "../../lib/drift.mts"

// Runs once a day. Reads every mapped Govee sensor and sends a phone notification
// when a humidor drifts out of its optimal range, and again when it's back to optimal.
export default async () => {
  const secret = Netlify.env.get("HV_CRON_SECRET")
  const apiKey = Netlify.env.get("GOVEE_API_KEY")
  if (!secret || !apiKey) {
    console.error("drift-check: HV_CRON_SECRET or GOVEE_API_KEY missing")
    return
  }
  await configurePush(secret)

  const snap = await rpc("hv_cron_snapshot", { p_secret: secret }) as { humidors: Humidor[]; subscriptions: Subscription[] }
  const subsByUser = new Map<string, Subscription[]>()
  for (const s of snap.subscriptions || []) {
    if (!subsByUser.has(s.user_id!)) subsByUser.set(s.user_id!, [])
    subsByUser.get(s.user_id!)!.push(s)
  }

  const gone = new Set<string>()
  for (const h of snap.humidors || []) {
    const reading = await readGovee(apiKey, h.govee_sku || "H5179", h.govee_device_id!)
    const { state, summary } = evaluate(h, reading)
    console.log("drift-check", summary)
    if (state === "unknown" || state === (h.alert_state || "")) continue

    const wasDrifting = h.alert_state === "drift"
    const subs = subsByUser.get(h.user_id) || []
    if (state === "drift" || wasDrifting) {
      const payload = state === "drift"
        ? { title: `Drift Alert: ${h.name}`, body: summary.replace(`${h.name}: `, "").replace(/^./, c => c.toUpperCase()), tag: `drift-${h.id}` }
        : { title: `${h.name} is back to optimal`, body: summary.replace(`${h.name}: `, "").replace(/^./, c => c.toUpperCase()), tag: `drift-${h.id}` }
      if (subs.length) {
        const res = await sendPush(subs, payload)
        res.gone.forEach(e => gone.add(e))
      }
    }
    await rpc("hv_cron_set_alert_state", { p_secret: secret, p_user: h.user_id, p_id: h.id, p_state: state })
  }
  for (const endpoint of gone) {
    await rpc("hv_cron_drop_subscription", { p_secret: secret, p_endpoint: endpoint }).catch(() => {})
  }
}

// 14:00 UTC = 9 AM Detroit in winter (10 AM in summer).
export const config: Config = { schedule: "0 14 * * *" }
