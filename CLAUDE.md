# Bush Riding — repo guide for Claude

This repo is the whole Bush Riding world: the Shopify theme (repo root), the
routes map site (`map/`) and its two Cloudflare Workers (`worker/`,
`diary-worker/`). Read this file before making changes; the Brand voice
section governs ALL copy written anywhere in the project.

## Brand positioning (source: "Bush Riding — Brand Positioning", March 2026)

**Positioning statement.** For gravel cyclists aged 20–35 who value
aesthetics, community, and authentic outdoor experiences over performance
metrics, Bush Riding is the fashion-led technical apparel brand that
prioritises peaceful exploration and genuine connection — designed for riders
who care more about the detour than the podium. Unlike performance-obsessed
cycling brands, Bush Riding celebrates the journey, community, and style.

**Audience — "The Conscious Explorer".** 20–35, urban-based but seeks
gravel/nature, mid-tier premium disposable income, brand-conscious. Values
identity expression, authenticity, community, aesthetics. Into film
photography, storytelling, exploration. Tired of boring outdoor brands;
doesn't want to look like "dad in Lycra". Rides 100 km but doesn't obsess
over pace; organises café stops; wants to look good on AND off the bike.
Buys into culture, not just product function.

**Core promise.** Technical gravel apparel that lets you explore in style,
connect with community, and express your authentic self on every ride.
Proof points: designed in Australia; premium materials at accessible mid-tier
pricing; community-first launch (Strava groups, monthly rides);
photography-led storytelling; gender-neutral.

**Personality.** Playful, authentic, relaxed, community-oriented, culturally
aware. Secondary: innovative (but not loud about it), fashion-conscious,
slightly irreverent.

**Tone of voice.** Effortlessly cool and grounded — a seasoned explorer who
doesn't need to brag. Conversational, like sharing stories around a campfire.
"We speak like humans, not marketing departments."

Rules that shape every sentence:
- **Exploratory & curious** — frame rides as adventures, not workouts;
  celebrate unknown paths and the "bush" mentality.
- **Community-first** — say "we"/"us", not "you". No competitive posturing.
- **Comfortably technical** — explain features through experience ("so you
  can ride longer"), never spec-speak first.
- **Responsibly made** — honest, thoughtful, never preachy. Australian roots
  matter: local design, global perspective.
- **Lead with feeling, support with function.** Journey over destination.
  Authentic over polished. Show, don't sell ("we document, we don't
  advertise"). Inclusive, not exclusive (gender-neutral, accessible pricing).

Voice examples (from the document):
- Not "Our premium gravel jersey features cutting-edge fabric" →
  "Designed for those long days when the road turns to dirt and you're not
  sure where you'll end up — in the best possible way."
- Not "Join our exclusive community." → "Ride with us. Share your stories.
  Let's explore together."
- Not "High-performance cycling apparel." → "Kit that moves with you, built
  for comfort on every surface — because the best rides are the ones where
  you forget what you're wearing."

**Visual identity.** Documentary/film photography over polished campaign
style; Australian landscape; product shown in action with an adventure
storytelling lens; community-focused imagery with a sprinkle of
fashion-forward shots. Minimalist type logo with a vintage feel (old outdoor
guides). Muted colour palette inspired by Australian landscapes. Imagery does
most of the work — text and icon as support. Show, don't tell.

## What lives where

- **Repo root** — the Shopify theme (Dawn-based). The published store theme
  follows `main`; Shopify's GitHub integration syncs connected branches.
  The storefront is the October 2026 redesign
  (`docs/design_handoff_storefront_redesign/` — README.md is the spec, the
  Hifi `.dc.html` files are the visual reference). Every storefront page is
  an `sections/alpine-*.liquid` section with `snippets/alp-*.liquid`, styled
  by `assets/alpine.css` and driven by `assets/alpine.js` on `--alp-*`
  tokens (the prefix is historical). Shared config — Rides /
  About / Bush Map pages, map API, time zone, weather, Strava — is in
  Theme settings → Bush Riding, read through `snippets/alp-link.liquid`.
  The header nav is plain links — Shop, Bush Map, Community (the Rides
  page; "Rides" was renamed Community in Dec 2026) — no dropdown menus on
  desktop or in the phone menu (owner, Dec 2026); only Search opens a
  panel. The shop menu snippet (`snippets/alp-shop-links`) is built from
  Shopify itself:
  product Types first (Shorts → its url_for_type page), then collections.
  A collection whose handle matches a Type (`shorts` for Shorts) stands in
  for that Type everywhere — that is how a Type gets Shopify's filters,
  which don't exist on automatic Type pages.
  The collection page (`sections/alpine-catalogue.liquid`, Nov 2026, after
  the Aritzia page the owner chose as the reference): name + count, the
  categories as photo tiles (`snippets/alp-cat-tiles`), Size / Colour /
  All filters buttons, then products on the first screen as shop cards
  (`snippets/alp-pcards` → `alp-pcard`, Sonny reference, Nov 2026 — also
  the home product row): one card per colour, four across edge to edge
  (2×2 on phones), 5:6 photo fading to a model shot on hover; on the
  home page ← → arrows (swipe on phones) step through the colour's
  photos, as on the Sonny shop. The card
  photo and hover photo are picked by media alt text — "Black" for the
  colour's product shot, "Black, model" for its model shot; the first card
  plays the product's video if it has one; the Story block (photo + words)
  sits in the grid after the 8th product, or after the last while there
  are fewer. Nothing tall goes above the products. Type headings only
  appear where a page mixes two or more Types. A coming-soon category
  is an EMPTY collection (Shopify has no Type without a product): it shows
  as "soon" in the menu and its page is a Notify me signup, tagged
  next-drop + the collection handle. Never show placeholders beside real
  products. There is no shop landing
  page — the header's Shop dropdown is it.
  Pages need no template choice: the default `page.json` carries the About,
  Rides, Bush Map and Contact layouts, each shown only for its page handle
  (`about`, `rides`, `bush-map`, `contact`). About (Dec 2026) follows the
  Sonny "Our story" page: big centred title, then Row blocks — a square
  photo beside centred words, swapping sides — every word editable in the
  theme editor. A full-colour About was tried and rejected; keep it
  simple. Contact (Nov 2026)
  is olive / bone / mist with Shopify's contact form, every word a setting. The blog template is the Rides layout too, so Rides
  works before a rides page exists.
  The product page (`sections/alpine-product.liquid`, Satisfy reference
  layout) reads product metafields in the `custom` namespace — statement,
  spec_pills, story_lines, feature_rows (a list of Product feature
  metaobjects — title, words, photo — shown under the carousel; no photo =
  words only), model_note, silhouette, and the
  accordion fields usage/technology/features/composition_care/warranty —
  and hides each block while its field is empty. The list is in the
  section's header comment. The info column is kept simple on purpose
  (owner, Nov 2026): name, price, spec pills, colour, size, buttons, help
  accordions — no temperature, weather, route or "Field notes" blocks.
  Checkout stays short: product → size → Buy now (phones) or Add to cart →
  Checkout in the drawer (desktop). Quick add on product cards was removed
  in Oct 2026 at the owner's request (too glitchy) — cards link to the
  product page. Don't add steps to the product-page path. Dawn's own sections remain
  only for accounts, policies and the password page (`main-waitlist`
  + `assets/waitlist.css`).
- **`map/`** — bushridingmap.com… now **map.bushriding.cc**: static MapLibre
  routes map deployed by Cloudflare Pages (output dir `map`), plus Pages
  Functions in `functions/`. SEO route pages under `map/routes/**` are
  GENERATED by `scripts/generate-route-pages.js` — never hand-edit them.
- **`worker/`** — Cloudflare Worker `bush-riding-map-api`
  (map-api.bushriding.cc): community route submissions, moderation, events.
- **`diary-worker/`** — Cloudflare Worker `bush-riding-diary`
  (diary.bushriding.cc, reached same-origin via the `/diary-api` Pages
  proxy): accounts + ride diary. Both Workers deploy via Cloudflare's
  Git-connected builds (root dirs `/worker`, `/diary-worker`).
- **`docs/design_handoff_storefront_redesign/`** — the storefront redesign
  handoff (spec, hi-fi and wireframe prototypes, the design chat). Nothing
  here ships.
- **`docs/design-system/`** — the archived Claude Design handoff bundle.
  `docs/design-system/project/readme.md` is the governing design document:
  the palette (with the brand-board PDFs that prove the hexes), the type
  tiers, content rules and visual foundations. Read it before changing
  anything visual. Nothing here ships — Shopify only uploads the recognised
  theme directories, and Theme Check is told to skip `docs/`. The prototypes
  are mockups; `assets/alpine.css` is the shipping source of truth, and when
  the two disagree the live theme wins and the document gets corrected.

## Branch workflow

`main` = production. `develop` = integration; day-to-day work lands here
first, publish by merging `develop` → `main`. `feature/*` for experiments.
Never force-push shared branches.

## Hard-won rules

1. **Always `git pull --rebase` before editing on a Shopify-connected
   branch.** The Shopify bot commits editor changes back ("Update from
   Shopify…") and has at least once pushed a STALE copy of assets, silently
   reverting recent code. After pulling, check that your recent changes are
   still present in the files you're about to touch.
2. `templates/*.json`, `sections/*-group.json`, `config/settings_data.json`
   are shared with the theme editor — treat them as editor-owned; change
   code-owned files (`sections/*.liquid`, `assets/*`) freely.
3. Theme-editor compatibility: sections must always carry a complete
   `{% schema %}`; the editor re-renders section HTML on every tweak, so any
   JS that reveals/animates content must handle `shopify:section:load` and
   `Shopify.designMode` (see `assets/alpine.js`).
4. Everything in `assets/alpine.css` is prefixed `alp-` to avoid colliding
   with Dawn's `base.css`. Keep it that way.
5. The map site and Workers changed domain from bushridingmap.com to
   map.bushriding.cc / map-api.bushriding.cc — old-domain references only
   belong in `map/_redirects` (301s) and nowhere else.
6. **Theme design changes are scoped per platform.** Mobile and desktop are
   deliberately designed differently. If a request doesn't say whether it
   applies to mobile, desktop/tablet, or both, ASK before building — don't
   assume both.
7. Render theme images with `image_url | image_tag` (never CSS
   background-image) so the focal point set in the Shopify editor is honoured.
