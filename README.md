# Humidor Vault

Personal cigar ledger, smoke map and Govee humidor telemetry.

- `public/` – the static site (index.html, compiled Tailwind in `assets/app.css`, self-hosted Leaflet and supabase-js in `vendor/`, `js/cloud.js` for auth and database sync, PWA manifest and icons)
- `netlify/functions/identify-cigar.mts` – AI band scanner and text auto-fill (Gemini or OpenAI, selectable in the app, Auto falls back from Gemini to OpenAI)
- `netlify/functions/govee.mts` – Govee OpenAPI proxy (needs `GOVEE_API_KEY`)
- `netlify/functions/drift-check.mts` – scheduled daily (14:00 UTC): reads Govee sensors, sends phone notifications on drift / back to optimal (needs `HV_CRON_SECRET`)
- `netlify/functions/push-alerts.mts` – test alert and "check now" for the signed-in user; `public/sw.js` shows the notifications
- `supabase/schema.sql` – tables `hv_humidors`, `hv_cigars`, `hv_smoke_sessions`, `hv_wishlist`, row level security, and the `cigar-photos` bucket (already applied to the Verde project)

Netlify environment variables: `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `GOVEE_API_KEY`, `ALLOWED_EMAILS` (comma-separated; only these accounts can use the AI and Govee functions). Gemini and OpenAI credentials are injected by Netlify AI Gateway; set your own `GEMINI_API_KEY` / `OPENAI_API_KEY` to bypass it. Optional `GEMINI_MODEL` / `OPENAI_MODEL` pick specific models.

After editing classes in `public/index.html`, run `npm run build:css`.

After pushing changes, run **Trigger deploy → Deploy project without cache** in Netlify; a quick git deploy has been seen to drop the AI Gateway credentials ("no credentials" in AI search).
