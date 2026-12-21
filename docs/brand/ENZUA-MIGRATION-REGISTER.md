# Enzua product identity migration

Status date: 21 December 2026. This is a product-identity migration on the existing NEØ codebase. Operational data, database names, RPC contracts, payment integrations, workspace branding and tenant permissions remain unchanged.

## Source baseline

- Branch: `work/neo-integrated-20261123-140657`.
- Existing Cloudflare entry: `https://neo-preview.neo-hospitality.workers.dev`.
- Existing Lovable entry and managed-service bridge: `https://horizon-prime-os.lovable.app`.
- Existing host name, Worker identifiers, database schema, API contracts, migrations, integration settings and historical documents are retained as technical compatibility identifiers.
- Existing property/tenant logo, name and theme data continue to come from their saved configuration. Enzua is the platform identity only.
- Existing NEØ manifest, icon files and deployed behaviour remain the default unless `VITE_PRODUCT_BRAND=enzua` is explicitly set for a separate build.

## Implemented in source

- Added one build-time product identity configuration. The legacy value is the safe default. An Enzua build selects Enzua, IMARVO attribution, the new app metadata and the Enzua design palette.
- Added Enzua and IMARVO SVG lockups, a standalone Enzua U mark and a separate Enzua web manifest.
- Connected the common sign-in, front door, workspace shell identity, app install prompt, startup frame, receipts and document attribution to the selected product identity.
- Added Enzua palette values for shared semantic UI tokens, authentication styling and public surfaces. Existing tenant branding remains above the platform defaults.
- Kept the old public endpoints and the managed Horizon bridge. Configured Enzua origin support is opt-in and fails closed when absent.
- Added a product identity unit check. No transaction, role, stock, payment or reservation logic is changed by this rebrand layer.

## Required external configuration before an Enzua release

No new public origin has been provisioned or verified. Do not publish a guessed host. Before the Enzua build can be deployed, the owner must select and control an available address (for example, an account-owned Workers.dev name or enzua.io after domain approval), then configure that exact HTTPS origin in `VITE_PUBLIC_SITE_URL` and `PUBLIC_SITE_URL`.

Because it is a separate Worker/site, provision and verify its own existing-runtime bindings and server secrets for the same approved backend. Do not copy secret values into source, build output, browser code or this register. Verify the same Supabase project, Auth redirect allowlist, password-reset/email-verification URLs, CORS origins, session and cookie behaviour, payment callback origin, public app URLs and print-agent connection. The existing payment release gate must stay unchanged.

The current Worker deployment script explicitly targets `neo-preview`. It must continue to do so for the legacy NEØ link. A second Worker needs an account-controlled name and verified bindings; changing the existing script target would replace the old service and is not the migration intended here. No domain purchase, new infrastructure spend, DNS change or production publication has been made.

## Cloudflare connection check · 21 December 2026

- The Enzua Cloudflare account has a `neo-source` Worker project connected to `buildwithksforge-devlab/NEO_SOURCE` on `work/neo-integrated-20261123-140657`. This is not the existing `neo-preview` Worker and must remain a separate release path.
- The `neo-source` Production and Preview Base runtime-variable tables were empty, its Preview Base had no bindings, and build details showed no build variables. This account's Worker therefore did not have Supabase or bridge settings at inspection time.
- The API-triggered build logs checked out `51196e3` and failed because that revision lacked the required `previews` block. Commit `9d3a233` added the block and completed the build/upload, but Wrangler reported that the branch preview had no active URL. `preview_urls: true` is now set here to let the next branch build publish its preview address without changing a production route.
- The NEØ deployment path is separate: `scripts/deploy-neo-preview.ps1` fixes the target to Worker `neo-preview`, pins the legacy brand to `neo`, preserves saved Worker variables, and gates upload on typecheck, build smoke, release fingerprint, migration checks and payment-queue safeguards. That script must not be retargeted to Enzua.
- The browser client uses `VITE_SUPABASE_URL` and `VITE_SUPABASE_PUBLISHABLE_KEY` directly. The bridge covers selected privileged paths and cannot replace those browser settings. Keep `SUPABASE_SERVICE_ROLE_KEY` and `NEO_BRIDGE_SECRET` server-only. Configure the Enzua Worker with the same approved Supabase project and bridge setup through Cloudflare runtime/build settings; set `NEO_BRIDGE_ORIGIN` to the existing Horizon bridge origin and configure public origins only after Cloudflare assigns the Enzua URL.
- Verification remains open: the local Enzua build succeeds, but Cloudflare's `9d3a233` branch build has no active URL and the account's Worker settings do not show the required Supabase or bridge values. Enzua sign-in and workspace data therefore have not been verified.

## Asset and installation register

| Item | Source state | Migration state |
|---|---|---|
| Enzua wordmark | References embedded in the founder's brief; no standalone source file in the repository | SVG source added from the supplied name and visual direction; replace with the founder's original vector before claiming exact-logo acceptance |
| Enzua symbol | Reference image embedded in the brief; no standalone source file in the repository | SVG mark added; exact founder artwork remains to be supplied/exported |
| IMARVO wordmark | Reference image embedded in the brief; no standalone source file in the repository | SVG text lockup added; exact founder artwork remains to be supplied/exported |
| Favicon and PWA | Existing NEO PNG/ICO/manifest files | Enzua SVG manifest/icon added; legacy assets untouched. Native package identifiers and existing NEØ installs have not been renamed |
| Push notification name | Existing push service worker | Brand name resolves by host; new origin still needs install/device verification |
| Font and colours | Locally shipped approved fonts already include Manrope | Enzua uses Manrope and the supplied porcelain/aubergine/iris/mist palette; tenant-selected styling still takes precedence |
| Documents | Hotel legal identity and saved property branding | Enzua/IMARVO product attribution changes by build; customer and historical document data are preserved |
| Social preview | Existing NEO artwork | Still NEO artwork; create/use an approved Enzua social preview asset before public launch |
| Downloadable print agent | Existing package named `NEO-Print-Agent-Windows.zip` | Package identity/signature is intentionally untouched; a rebranded signed package needs a separate release and update-path review |

## Retained legacy references

`neo_*` database/RPC names, environment binding names, payment and managed-relay routes, audit and test evidence, the old host, and historical document/print package identifiers remain as compatibility or provenance identifiers. They are not exposed as the Enzua product name on the shared identity surfaces changed here. Some deeper route copy still contains literal NEØ wording; it is recorded for a source-level customer-facing copy sweep, not silently rewritten by a global DOM observer. That sweep must preserve the legacy build's text and all property-specific branding.

## Verification still required

Verified on 21 December 2026: TypeScript completed; the full Enzua build completed with `VITE_PUBLIC_SITE_URL=https://preview.enzua.io`; the default NEØ Cloudflare-target build completed; the default build smoke passed; and the compiled public output retained the NEØ manifest while including the Enzua assets. `git diff --check` passed. Vitest could not start because esbuild, through the workspace's linked `node_modules`, was denied access while resolving `vitest.config.ts`; focused unit tests therefore remain unverified. Browser/device visual review, exact approved artwork, existing regressions and a new-origin preview remain open. Build warnings include existing validator deprecations, oversized chunks and an ineffective dynamic import. None of these results certify provider settlement or the 34 operational workflows.

The existing `scripts/deploy-neo-preview.ps1` now explicitly builds the legacy NEØ identity even if the shell contains an Enzua brand flag. It still targets only `neo-preview`. Do not deploy an Enzua build to this Worker. No Enzua production link can be issued until the account-controlled destination, Auth/CORS allowlists, runtime bindings and independent Worker deployment target are provisioned and verified.

## Rollback

For the existing NEØ release, keep `VITE_PRODUCT_BRAND` unset or set it to `neo`; the existing Worker script keeps its `neo-preview` target. To roll back an Enzua preview, stop routing users to that separate origin and rebuild it with `VITE_PRODUCT_BRAND=neo`. Do not rename or delete database, tenant, Worker, Auth, payment or printing identifiers as part of rollback.
