// Verifies the caller's Supabase session so only signed-in Humidor Vault users
// can spend the Gemini / Govee API quota behind these functions.
export type AuthResult = { user: { id: string; email?: string } } | { response: Response }

export async function requireUser(req: Request): Promise<AuthResult> {
  const url = Netlify.env.get("SUPABASE_URL")
  const anon = Netlify.env.get("SUPABASE_ANON_KEY")
  if (!url || !anon) {
    return { response: Response.json({ error: "Server is missing SUPABASE_URL / SUPABASE_ANON_KEY." }, { status: 500 }) }
  }
  const auth = req.headers.get("authorization") || ""
  if (!auth.startsWith("Bearer ")) {
    return { response: Response.json({ error: "Sign in required." }, { status: 401 }) }
  }
  const res = await fetch(`${url.replace(/\/$/, "")}/auth/v1/user`, {
    headers: { apikey: anon, Authorization: auth },
  })
  if (!res.ok) {
    return { response: Response.json({ error: "Your session expired. Please sign in again." }, { status: 401 }) }
  }
  const user = await res.json()
  return { user }
}
