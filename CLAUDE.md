# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

```bash
npm run dev       # Dev server (Vite, hot reload)
npm run build     # Production build → dist/
npm run preview   # Preview the production build locally
npm test          # Strix API client tests (node:test, no deps)
```

No linter is configured. The only tests are `test/strix.test.mjs`.

**Asset generators** (run from repo root with Node.js):
```bash
node gen-icons.cjs           # Generates public/icons/icon-192.png and icon-512.png
node gen-feature-graphic.cjs # Generates public/feature-graphic.png (1024×500 Play Store banner)
```

**Android TWA build** (runs in GitHub Actions — see `.github/workflows/build-android.yml`):
```bash
node twa/gen-android.cjs     # Generates the full Gradle project in twa/android/
# Then built via: gradle assembleRelease (inside the workflow)
```

## Architecture

**Stack:** React 18 (no router) + Vite + Supabase + Vercel

### Frontend — single file SPA

All UI lives in `src/App.jsx` (~2600 lines). There is no routing library — the app uses a `page` state string (`'resumen' | 'calendario' | 'gastos' | 'flota' | 'stats' | 'admin'`) and `authState` (`'loading' | 'auth' | 'inactive' | 'onboarding' | 'app' | 'demo'`) to render the correct screen.

Key component hierarchy:
- `App` — root, owns all state, handles auth lifecycle and data loading
  - `AuthScreen` — login/register/Google OAuth + "Probar Demo" button
  - `OnboardingScreen` — first-run wizard (config turno base, add autos/choferes)
  - `InactiveScreen` — shown when account is pending approval or subscription expired
  - `SubscriptionScreen` — Mobbex payment trigger
  - `AdminScreen` — admin panel (activate users, extend subscriptions)
  - `TutorialOverlay` — 7-slide onboarding tutorial with CSS mockup illustrations; always shown on demo entry, shown once for real users (keyed by `localStorage.flota_tutorial`)
  - `ResumenPage` — dashboard (weekly/monthly income, maintenance alerts)
  - `CalendarioPage` → `DayModal` — shift calendar; tapping a day opens a modal to register turno/franco
  - `GastosPage` — expense list + add form
  - `FlotaPage` — tabbed: `AutosTab` | `MantItemsTab` | `DeudasTab`
  - `StatsPage` — 6-month bar chart, deuda histórica

**Demo mode:** `isDemoMode` flag is set by `enterDemoMode()`. All data functions short-circuit to return data from `src/demoData.js`. Mutations show a toast instead of hitting Supabase.

### Data layer (`src/data.js`)

All Supabase calls are thin async functions exported from `data.js`. Every write uses `uid()` (gets current session user ID) to scope data per-user. RLS in Supabase enforces the same scoping server-side.

**Choferes are never hard-deleted.** `deleteChofer()` sets `activo = false` — a real DELETE used to cascade away every turno and franco, silently wiping the auto's income history. Money aggregation (`getResumen`, `getMonthlyStatsByAuto`, `getDeudaHistorica`) counts inactive choferes so past income survives; operational views (calendar, deuda list, flota list) use `config.choferes_activos` and hide them. Debt stops accruing at `desactivado_en`.

The heavy query is `getResumen()` — it fetches autos, choferes, turnos, francos, gastos, kms, config, mantenimiento, and user_mant_items in parallel and assembles the full fleet state object that most pages consume.

### Backend (Vercel Serverless Functions)

- `api/mobbex-create.js` — creates a Mobbex checkout session for subscriptions
- `api/mobbex-webhook.js` — receives Mobbex payment confirmations and calls `admin_add_payment` RPC to extend the user's subscription in Supabase

Required Vercel env vars: `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `MOBBEX_API_KEY`, `MOBBEX_ACCESS_TOKEN`, `MOBBEX_PRICE`, `CRON_SECRET`, `VAPID_*`, `STRIX_CLIENT_AUTHORIZATION`

### Database (Supabase)

Run migrations in order in Supabase SQL Editor:
1. `migration.sql` — full schema (destructive, drops all existing tables)
2. `migration_addendum.sql` — adds `turno_base` to autos, `user_mant_items` table, performance indexes
3. `migration_addendum2.sql` — adds `vtv_vence` and `seguro_vence` columns to autos
4. `migration_addendum3.sql` — chofer login (token/QR linking), `comprobante_url` + `marcado_por` on turnos
5. `migration_addendum4.sql` — soft delete for choferes (`activo`, `desactivado_en`); flips the turnos/francos `chofer_id` FKs from ON DELETE CASCADE to ON DELETE RESTRICT
6. `migration_addendum5.sql` — repair zones on gastos (`zonas` TEXT[], `eje`, `lado`, `repuesto`, `taller`)
7. `migration_addendum6.sql` — `patente` on autos, `km_diarios`, `strix_sesion`, and the `strix_estado()` RPC
8. `migration_addendum7.sql` — `strix_estado()` also returns the failure reason

All tables use RLS with `auth.uid() = user_id` policies. Admin operations use Postgres functions (`get_all_profiles`, `admin_set_activo`, `admin_add_payment`) called via `supabase.rpc()` because the service role key is only used server-side in the webhook.

### Strix (GPS mileage)

`api/strix-km.js` is a Vercel Cron (06:30 UTC / 03:30 AR) that pulls each car's daily km from the Strix tracker API into `km_diarios`, and refreshes `kms.kms_actuales` from the tracker odometer — the maintenance alerts used to depend on that being typed in by hand. `api/_strix.js` holds the client (Vercel ignores `api/` files prefixed with `_`). Cars are matched to trackers by `autos.patente` ↔ `info.domain`.

Three things about this API will bite you, none of them documented anywhere:

- **`Accept-Language` is mandatory.** Without it every authenticated endpoint returns `406`, with an empty body, even with a valid token. Endpoints that exist answer 406; ones that do not answer 404 — that is how you tell them apart.
- **The refresh token rotates on every call.** Each `/oauth/token` response carries a new one and kills the old. It therefore cannot live in an env var: it lives in `strix_sesion` (no RLS policies, so service-role only) and is written *before* the access token is used. Losing it means re-capturing with mitmproxy.
- **`Number(null)` is `0`.** `accumulated_mileage` must be null-checked explicitly or a missing field silently becomes "the car did not move".
- **The odometer cannot be trusted.** On 2026-12-15 the tracker reported 4,482,960 km for a car that stood at 206,397 the week before, and the cron wrote it straight into `kms.kms_actuales`, which drives the maintenance alerts. `odometroPlausible()` now rejects anything that goes backwards or jumps more than `MAX_KM_POR_DIA` (1500) per elapsed day. When it rejects, `actualizarOdometro()` rebuilds the value from `km_diarios` instead of letting it freeze — the daily figures come from a different endpoint and stayed correct throughout that episode.
- **`Malformed header` means the *client* credential, not the token.** `STRIX_CLIENT_AUTHORIZATION` must be the whole header value, `Basic ` and all — mitmweb shows it as `authorization: Basic eWNX…` and copying just the value is the easy mistake. `normalizarClientAuth()` now adds the scheme when it is missing, and the two failure modes are reported apart: malformed header → fix the env var; `invalid_grant` → the refresh token died, re-capture with mitmproxy.

The API is undocumented and was mapped by intercepting the iPhone app, so it can change without notice. Everything fails loudly, never deletes data, and pushes a "renovar la sesión" notification when auth breaks.

### PWA / Android

- `public/sw.js` — service worker with stale-while-revalidate strategy. Cache name is `flota-v22`. **When deploying breaking JS changes, bump the cache name** so old clients clear their cache on next activation.
- `public/manifest.json` — PWA manifest targeting `flota-v2.vercel.app`
- `public/.well-known/assetlinks.json` — Digital Asset Links for Android TWA verification. The SHA-256 fingerprint here must match the keystore used to sign the APK. **After any new Android build with a new keystore, update this file.**
- `twa/gen-android.cjs` — generates a complete Gradle 8.x + AGP 8.3.2 Android project from scratch. Keystore path is resolved via `rootProject.file()` relative to `twa/android/`.
- The GitHub Actions workflow (`build-android.yml`) restores the keystore from the `KEYSTORE_B64` secret if set, otherwise generates a new one and outputs the base64 + SHA-256 in the run summary.
