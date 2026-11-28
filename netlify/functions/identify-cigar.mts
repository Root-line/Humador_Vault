import type { Context } from "@netlify/functions"
import { GoogleGenAI } from "@google/genai"
import OpenAI from "openai"
import { requireUser } from "../../lib/auth.mts"

// POST /.netlify/functions/identify-cigar
// Body: { hint?: string, image?: { mimeType: string, data: base64 }, provider?: "auto" | "gemini" | "openai" }
// Returns the structured cigar spec JSON used by the Add Cigar form.

const MAX_IMAGE_B64 = 4_000_000 // ~3 MB binary; the browser sends ~1024px JPEGs well under this

const candidateSchema = {
  type: "OBJECT",
  properties: {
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
  required: ["confidence", "brand", "name", "strength", "flavorTags", "tastingNotes", "vitolaNeedsConfirmation"],
}

const cigarSchema = {
  type: "OBJECT",
  properties: {
    isCigar: { type: "BOOLEAN", description: "false if the photo/text clearly is not a cigar" },
    note: { type: "STRING", description: "One short sentence for the user, e.g. why there are several candidates" },
    candidates: {
      type: "ARRAY",
      items: candidateSchema,
      description: "1 to 3 possible matches, best first. Use several when the band or name is ambiguous (different lines or sizes).",
    },
  },
  required: ["isCigar", "note", "candidates"],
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
- Never invent a blend you are unsure exists; prefer the closest well-known match with low confidence.
- Return 1 to 3 candidates, best match first. Give more than one only when it is genuinely ambiguous (e.g. same band on Maduro and Natural, or several sizes).`

// JSON Schema version of cigarSchema for OpenAI structured outputs (strict mode:
// every property required, optional values allowed to be null).
const lower = (t: string) => t.toLowerCase()
function toOpenAiSchema(schema: any): any {
  if (schema.type === "OBJECT") {
    const props: Record<string, unknown> = {}
    for (const [k, v] of Object.entries<any>(schema.properties)) {
      const conv = toOpenAiSchema(v)
      props[k] = schema.required.includes(k) ? conv : { ...conv, type: [conv.type, "null"] }
      if (!schema.required.includes(k) && conv.enum) props[k] = { ...conv, type: [conv.type, "null"], enum: [...conv.enum, null] }
    }
    return { type: "object", properties: props, required: Object.keys(schema.properties), additionalProperties: false }
  }
  if (schema.type === "ARRAY") return { type: "array", items: toOpenAiSchema(schema.items), ...(schema.description ? { description: schema.description } : {}) }
  const out: any = { type: lower(schema.type) }
  if (schema.enum) out.enum = schema.enum
  if (schema.description) out.description = schema.description
  return out
}
const openAiSchema = toOpenAiSchema(cigarSchema)

type Image = { mimeType?: string; data?: string } | null
class ProviderError extends Error {
  constructor(message: string, public status?: number) { super(message) }
}

// GEMINI_API_KEY / GOOGLE_GEMINI_BASE_URL are injected by Netlify AI Gateway.
// If you set your own GEMINI_API_KEY in Netlify, the gateway steps aside and Google is called directly.
async function askGemini(text: string, image: Image): Promise<string> {
  if (!Netlify.env.get("GEMINI_API_KEY")) throw new ProviderError("Gemini is not available (no credentials).", 503)
  const parts: unknown[] = [{ text }]
  if (image) parts.push({ inlineData: { mimeType: image.mimeType, data: image.data } })
  const genAI = new GoogleGenAI({})
  const models = [...new Set([Netlify.env.get("GEMINI_MODEL"), "gemini-3.8-flash", "gemini-2.5-flash"].filter(Boolean) as string[])]
  let lastErr: any = null
  for (const model of models) {
    try {
      const response = await genAI.models.generateContent({
        model,
        contents: [{ role: "user", parts: parts as never }],
        config: { responseMimeType: "application/json", responseSchema: cigarSchema as never, temperature: 0.2 },
      })
      return response.text || ""
    } catch (err: any) {
      lastErr = err
      console.error(`Gemini error on ${model}:`, err?.status, String(err?.message).slice(0, 400))
      if (err?.status !== 404 && err?.status !== 400) break // only try the next model if this one is unavailable
    }
  }
  throw new ProviderError(lastErr?.status === 429 ? "Gemini rate limit reached." : "Gemini returned an error.", lastErr?.status)
}

// OPENAI_API_KEY / OPENAI_BASE_URL are injected by Netlify AI Gateway the same way.
async function askOpenAI(text: string, image: Image): Promise<string> {
  if (!Netlify.env.get("OPENAI_API_KEY")) throw new ProviderError("OpenAI is not available (no credentials).", 503)
  const client = new OpenAI()
  const content: any[] = [{ type: "text", text }]
  if (image) content.push({ type: "image_url", image_url: { url: `data:${image.mimeType};base64,${image.data}` } })
  const models = [...new Set([Netlify.env.get("OPENAI_MODEL"), "gpt-6.1-sol", "gpt-6-luna", "gpt-5-mini", "gpt-4o-mini"].filter(Boolean) as string[])]
  let lastErr: any = null
  for (const model of models) {
    try {
      const completion = await client.chat.completions.create({
        model,
        messages: [{ role: "user", content }],
        response_format: { type: "json_schema", json_schema: { name: "cigar_specs", strict: true, schema: openAiSchema } },
      })
      return completion.choices[0]?.message?.content || ""
    } catch (err: any) {
      lastErr = err
      console.error(`OpenAI error on ${model}:`, err?.status, String(err?.message).slice(0, 400))
      if (err?.status !== 404 && err?.status !== 400) break
    }
  }
  throw new ProviderError(lastErr?.status === 429 ? "OpenAI rate limit reached." : "OpenAI returned an error.", lastErr?.status)
}

const PROVIDERS = { gemini: { label: "Gemini", ask: askGemini }, openai: { label: "OpenAI", ask: askOpenAI } } as const
type ProviderKey = keyof typeof PROVIDERS

export default async (req: Request, _context: Context) => {
  if (req.method !== "POST") return Response.json({ error: "Use POST." }, { status: 405 })

  const auth = await requireUser(req)
  if ("response" in auth) return auth.response

  let body: { hint?: string; image?: { mimeType?: string; data?: string }; provider?: string }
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

  const choice = body.provider === "openai" || body.provider === "gemini" ? body.provider : "auto"
  const order: ProviderKey[] = choice === "auto" ? ["gemini", "openai"] : [choice]
  const text = prompt(hint, Boolean(image))
  const failures: string[] = []

  for (const key of order) {
    const provider = PROVIDERS[key]
    try {
      const raw = await provider.ask(text, image)
      const result = JSON.parse(raw)
      result.candidates = (Array.isArray(result.candidates) ? result.candidates : []).slice(0, 3)
      return Response.json({ result, provider: key, providerLabel: provider.label, fellBack: failures.length > 0 })
    } catch (err: any) {
      const msg = err instanceof SyntaxError ? `${provider.label} returned an unreadable answer.` : err?.message || `${provider.label} failed.`
      failures.push(msg)
    }
  }

  return Response.json(
    { error: failures.join(" ") + (choice === "auto" ? "" : " You can switch AI provider and try again."), failures },
    { status: 502 },
  )
}
