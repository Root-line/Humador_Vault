import type { Context } from "@netlify/functions"
import { GoogleGenAI } from "@google/genai"
import { requireUser } from "../../lib/auth.mts"

// POST /.netlify/functions/identify-cigar
// Body: { hint?: string, image?: { mimeType: string, data: base64 } }
// Returns the structured cigar spec JSON used by the Add Cigar form.

const MAX_IMAGE_B64 = 4_000_000 // ~3 MB binary; the browser sends ~1024px JPEGs well under this

const cigarSchema = {
  type: "OBJECT",
  properties: {
    isCigar: { type: "BOOLEAN", description: "false if the photo/text clearly is not a cigar" },
    confidence: { type: "STRING", enum: ["high", "medium", "low"] },
    confidenceReason: { type: "STRING" },
    brand: { type: "STRING" },
    name: { type: "STRING", description: "Line / blend name without the brand, e.g. '1964 Anniversary Series Maduro'" },
    manufacturer: { type: "STRING", description: "Factory or company that makes it" },
    origin: { type: "STRING", description: "Country where rolled" },
    vitola: { type: "STRING", description: "Size name, e.g. Robusto, Toro, Churchill" },
    length: { type: "NUMBER", description: "Inches" },
    ringGauge: { type: "NUMBER" },
    strength: { type: "STRING", enum: ["Mild", "Medium", "Full"] },
    wrapper: { type: "STRING" },
    binder: { type: "STRING" },
    filler: { type: "STRING" },
    estimatedRetailPrice: { type: "NUMBER", description: "Typical US retail price for ONE stick, USD" },
    flavorTags: { type: "ARRAY", items: { type: "STRING" }, description: "4-5 short flavor descriptors" },
    tastingNotes: { type: "STRING", description: "One or two sentences" },
    vitolaNeedsConfirmation: { type: "BOOLEAN", description: "true if the same band is used on several sizes and the size could not be determined" },
  },
  required: ["isCigar", "confidence", "brand", "name", "strength", "flavorTags", "tastingNotes", "vitolaNeedsConfirmation"],
}

const prompt = (hint: string, hasImage: boolean) => `You are an expert cigar sommelier and tobacconist.
${hasImage ? "Identify the cigar in the attached photo by reading the band typography, crest, sub-band (foot band) and the wrapper color." : "Identify the cigar described by the user."}
${hint ? `User hint (may be a name or just a size like "Toro"): "${hint}"` : ""}
Then fill in its full published specs: brand, line name, manufacturer, country of origin, vitola, length (inches), ring gauge, strength (Mild, Medium or Full only), wrapper, binder, filler, typical US retail price per single stick in USD, 4-5 flavor tags and short tasting notes.
Rules:
- If the hint names a size, use that size's dimensions.
- If the brand uses the same band across sizes and you cannot tell the size, pick the most common size and set vitolaNeedsConfirmation to true.
- If the image is blurry, has no readable band, or you are guessing, set confidence to "low" and explain in confidenceReason.
- If it is clearly not a cigar, set isCigar to false.
- Never invent a blend you are unsure exists; prefer the closest well-known match with low confidence.`

export default async (req: Request, _context: Context) => {
  if (req.method !== "POST") return Response.json({ error: "Use POST." }, { status: 405 })

  const auth = await requireUser(req)
  if ("response" in auth) return auth.response

  // GEMINI_API_KEY (and GOOGLE_GEMINI_BASE_URL) are injected by Netlify AI Gateway.
  // If you set your own GEMINI_API_KEY in Netlify, the gateway steps aside and Google is called directly.
  if (!Netlify.env.get("GEMINI_API_KEY")) {
    return Response.json(
      { error: "AI auto-fill is not available: no Gemini credentials (enable Netlify AI features or add GEMINI_API_KEY), then redeploy." },
      { status: 503 },
    )
  }

  let body: { hint?: string; image?: { mimeType?: string; data?: string } }
  try {
    body = await req.json()
  } catch {
    return Response.json({ error: "Invalid JSON body." }, { status: 400 })
  }

  const hint = String(body.hint || "").slice(0, 200).trim()
  const image = body.image && typeof body.image.data === "string" ? body.image : null
  if (!hint && !image) return Response.json({ error: "Send a cigar name or a band photo." }, { status: 400 })
  if (image) {
    if (image.data!.length > MAX_IMAGE_B64) return Response.json({ error: "Photo is too large." }, { status: 413 })
    if (!/^image\/(jpeg|png|webp|heic|heif)$/.test(image.mimeType || "")) {
      return Response.json({ error: "Unsupported image type." }, { status: 415 })
    }
  }

  const parts: unknown[] = [{ text: prompt(hint, Boolean(image)) }]
  if (image) parts.push({ inlineData: { mimeType: image.mimeType, data: image.data } })

  const genAI = new GoogleGenAI({})
  const models = [Netlify.env.get("GEMINI_MODEL"), "gemini-3.8-flash", "gemini-2.5-flash"].filter(Boolean) as string[]
  let text = ""
  let lastErr: unknown = null
  for (const model of [...new Set(models)]) {
    try {
      const response = await genAI.models.generateContent({
        model,
        contents: [{ role: "user", parts: parts as never }],
        config: { responseMimeType: "application/json", responseSchema: cigarSchema as never, temperature: 0.2 },
      })
      text = response.text || ""
      lastErr = null
      break
    } catch (err) {
      lastErr = err
      const status = (err as { status?: number }).status
      console.error(`Gemini error on ${model}:`, status, String((err as Error).message).slice(0, 400))
      if (status !== 404 && status !== 400) break // only fall through to the next model if this one is unavailable
    }
  }
  if (lastErr) {
    const status = (lastErr as { status?: number }).status
    const msg = status === 429 ? "AI rate limit reached. Try again in a minute." : "The AI service returned an error."
    return Response.json({ error: msg }, { status: 502 })
  }

  try {
    const result = JSON.parse(text)
    return Response.json({ result })
  } catch {
    console.error("Unparseable Gemini output", text.slice(0, 500))
    return Response.json({ error: "The AI could not identify this cigar. Try a clearer photo or type the name." }, { status: 422 })
  }
}
