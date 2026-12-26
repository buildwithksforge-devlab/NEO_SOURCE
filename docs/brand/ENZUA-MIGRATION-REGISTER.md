# Enzua Horizon U rebrand preview register

**Review date:** 24 December 2026
**State:** Deployed to the separate Enzua Worker; public branding/sign-in/manifest check passed. Full regression and signed-in workflow acceptance remain open.
**Source branch:** `work/neo-integrated-20261123-140657`
**Brand source:** `ENZUA_HorizonU_Social_and_OS_Kit.zip` (candidate v0.9)
**Source ZIP SHA-256:** `0679D11F9DD18ED2D4D56EADE029831CD87B764468A2F7A7499CEA59A1B0B2F0`

## Scope and brand decision

This is a brand layer over the existing Enzua/NEØ application. It does not replace operating workflows, tenant records, property identities, database objects, payment settings, integrations, user roles, or saved hotel artwork.

The selected kit contains 56 source files copied byte-for-byte under `public/brand/enzua/v0.9/`: 33 master SVGs, 20 app/browser icons and 3 theme/contrast files. It includes the exact Horizon symbol, Union U, supplied uppercase wordmark and logo variants. The separate blue/lavender Horizon-only ZIP was not mixed into this identity.

**Lowercase direction:** the founder selected lowercase `enzua` after the kit was supplied. The kit has no lowercase wordmark vector: its official vector spells uppercase `ENZUA`. Product labels and shared UI wordmarks therefore render `enzua` as live Manrope text with the lowercase `u` in signature red; the exact supplied Horizon symbol and install icons remain unchanged. This is an explicit preview treatment, not a claim that the lowercase letters or lowercase U are in the supplied vector. The founder should approve this rendered wordmark before publication. A future official lowercase vector should come from the brand owner, not be inferred from the uppercase paths.

The `Powered by IMARVO` mark remains separate. Its visual treatment is black on a white plate in small public-surface lockups. No trademark registration or legal-company status is claimed.

## Path-level implementation map

| Surface | Implementation | Evidence/status |
|---|---|---|
| Canonical asset store | Exact files in `public/brand/enzua/v0.9/{master,icons,theme}` | Source kit assets are retained without edits; build copies them into `.output/public/brand/enzua/v0.9/`. |
| Shared logo renderer | `src/components/brand/BrandLogo.tsx`, wired through `NeoIdentity.tsx` and `NeoGlyph.tsx` | Enzua full/symbol variants read the package paths; lowercase wordmark is explicitly the UI text treatment above. Theme-aware SVG pairs are selected for auto surfaces. |
| Main sign-in and welcome | `src/components/auth/AuthLayout.tsx` | Enzua mark/word treatment and new palette; both compact and full lockups use the dark-panel variant. |
| Public front door and guest shell | `FrontDoorScreen.tsx`, `NeoPublic.tsx`, `PublicAppShell.tsx` | Product mark appears on dark public panels with the correct surface choice. Tenant property names, logos and brand values continue to come from saved tenant configuration. |
| Staff navigation and platform screens | `Topbar.tsx`, `Sidebar.tsx`, `continue.tsx`, `platform-console.tsx` | Shared mark/word treatment is applied; sidebar emblem uses the dark-surface artwork. |
| Theme and hotel fallback | `src/styles.css`, `experience-brand.ts`, `public-apps.ts` | Enzua defaults use black `#000000`, carbon `#111111`, deep teal `#073F40`, signature red `#E32636`, cream `#FFF8E7`, white `#FFFFFF`. Existing tenant-level appearance continues to override platform defaults. |
| Startup screen | `src/lib/launch-splash.ts` | Uses exact supplied Horizon symbol, short lowercase word treatment, reduced-motion path, retry state, and a 650 ms maximum cold-start visual floor (dismisses when the app is painted). The synthetic rotating ring was removed. |
| Browser, PWA and push identity | `src/routes/__root.tsx`, `public/enzua.webmanifest`, `public/worker-push-sw.js`, `public/_headers` | ICO/SVG/16/32/48 PNG/apple touch and 192/512 PWA/maskable assets now point to package icons; install labels are lowercase `enzua`. Legacy NEO manifest and icon paths remain unchanged for NEO builds. |
| Printed business documents | `DocumentPreview.tsx`, `ThermalReceipt.tsx`, PDF renderers | Data and tenant header stay intact; Enzua product attribution is already sourced from `productIdentity.poweredBy` and resolves to IMARVO. Visual print proofs were not run in this rebrand pass. |
| Emails and legal identity | `emails/auth/*`, legal copy and sender configuration | Shared Supabase email source still says NEØ. The NEØ and Enzua products share the current auth project, so replacing this template would affect both. Keep as an explicit blocker until host-aware email templates/branding are separated. No sender, domain, legal name or provider setting was changed. |
| Native packages / device installs | Repository scan | No Android/iOS project source was found. Browser install assets are updated; already-installed device icon refresh has not been verified on real devices. |

## Remaining source-wide visible-copy inventory

This is not a blind text replacement. A `NEØ`/`NEO` search found further literal product copy in Intelligence, onboarding/import, admin/configuration, notifications, Finance explanations and some route metadata. Internal RPC names, server bindings, audit history, report references, CI contracts, receipt data and legacy NEO deployment paths are also present and remain compatibility identifiers. Some metadata is normalized to lowercase `enzua` at runtime, but this preview has not completed a source-by-source copy review of every literal product mention. The full ecosystem copy sweep, email split, screenshot/device visual review and user walkthrough remain open acceptance work.

## Verification

- Direct TypeScript command (`node node_modules/typescript/bin/tsc --noEmit`): passed.
- Enzua production build (`node scripts/build-enzua.mjs`): passed.
- Built server smoke (`node scripts/build-smoke.mjs --no-build`): passed: public entry, auth, privacy and terms returned 200; no broken interop destructures; preview HTTPS and private/no-store checks passed; stubbed print/communications routes did not make live requests.
- Public asset scan: passed with one non-production sentinel over 999 public files.
- Focused identity/accessibility/splash tests with `VITE_PRODUCT_BRAND=enzua`: 4 files, 19 tests passed after updating the public-app contrast assertion to validate WCAG AA rather than the former NEO hex value.
- The complete offline regression run finished at 630 files passed, 12 skipped, 7,267 passed tests and 155 skipped tests, with one failure in the old contrast assertion. That full run started before the test correction; the four-file rerun passed, but the full suite has not been rerun. The repository-wide regression gate is therefore not reported green.
- The deployed Enzua Worker is `https://enzua.enzuaio.workers.dev`, Worker version `f76aa5df-ab4e-4c33-acd2-2c3a7c39a248`. A live public check passed for `/`, `/auth`, the canonical favicon reference and the lowercase Enzua install manifest. The Worker secret-name gate passed before deployment; secret values were not read or printed.
- No signed-in workspace load, Supabase Auth redirect, real notification send, payment flow, physical print device, installed mobile-client refresh or live-capacity run was exercised.

The `npm run typecheck` wrapper was refused by the local NVM trust policy; the same TypeScript compiler was run directly from the installed dependency and passed. Existing build warnings include TanStack `inputValidator` deprecations, plugin/config notices and bundle-size warnings; they are not new branding errors and remain visible in build output.

## Release and rollback boundary

No database migration, secret value, Auth redirect, CORS setting, callback or payment gate was changed. The separately named Enzua Worker was deployed at the URL above; the existing NEØ Worker was left untouched. The Enzua payment queue intake and drain flags remain `false`.

For a local rollback, build with `VITE_PRODUCT_BRAND=neo`; the original NEO identity, assets and deployment script remain present. Remove the Enzua product setting from the preview build to restore the previous product identity. Tenant and operational data do not need rollback.

## Founder review items

1. Review the lowercase `enzua` text wordmark beside the unchanged supplied Horizon U symbol. Approve it as a preview treatment or supply a finalized lowercase vector that retains your required custom U geometry.
2. Review favicon, app icon, dark/light logo placement and the entrance motion on desktop and mobile.
3. Decide how separate NEØ and Enzua auth email branding should be delivered while retaining the shared Supabase project.
4. Review the deployed Enzua preview on desktop and mobile, including icon refresh on already-installed devices. The full suite and signed-in operations still need their own evidence before claiming end-to-end production readiness.
