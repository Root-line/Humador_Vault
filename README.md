# Humidor Vault

Personal cigar ledger, smoke map and Govee humidor telemetry.

- `public/` – the static site (index.html, compiled Tailwind in `assets/app.css`, self-hosted Leaflet and supabase-js in `vendor/`, `js/cloud.js` for auth and database sync, PWA manifest and icons)
- `netlify/functions/identify-cigar.mts` – Gemini band scanner and text auto-fill (needs `GEMINI_API_KEY`)
- `netlify/functions/govee.mts` – Govee OpenAPI proxy (needs `GOVEE_API_KEY`)
- `supabase/schema.sql` – tables `hv_humidors`, `hv_cigars`, `hv_smoke_sessions`, row level security, and the `cigar-photos` bucket (already applied to the Verde project)

Netlify environment variables: `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `GEMINI_API_KEY`, `GOVEE_API_KEY` (optional `GEMINI_MODEL`, default `gemini-2.5-flash`).

After editing classes in `public/index.html`, run `npm run build:css`.
