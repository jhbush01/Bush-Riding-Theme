// Bush Riding Map — community routes Worker.
// Endpoints:
//   POST /submit        public: accept a GPX submission (status=pending)
//   GET  /routes        public: approved community routes as GeoJSON (for the map)
//   GET  /file/<key>    public: serve a stored GPX/photo from R2
//   GET  /font/<name>   licensed web fonts, served only to the store's own pages
//   GET  /events        public: Community Bush Ride events as GeoJSON
//   GET  /email-check   public: can this domain take email? (the store's forms)
//   POST /preorder      public: record a pre-order (email, product, size) from the store
//   GET  /admin         private: Basic-auth admin page (routes + events)
//   GET  /admin/preorders      private: pre-orders, counted per size, and the list
//   GET  /admin/preorders.csv  private: the same list as a spreadsheet
//   POST /admin/action  private: approve / reject / remove a submission
//   POST /admin/edit    private: edit a published route's metadata in place
//   POST /admin/event/save    private: create or edit an event
//   POST /admin/event/delete  private: delete an event
//
// Bindings (wrangler.jsonc): DB (D1), BUCKET (R2).
// Secret: ADMIN_TOKEN (the admin password).
// Vars: ALLOWED_ORIGINS, PUBLIC_URL, SITE_URL (map site, for the admin events list).

import { parseGpx } from "./gpx.js";

const MAX_GPX = 5 * 1024 * 1024; // 5 MB
const MAX_PHOTO = 12 * 1024 * 1024; // 12 MB (phone photos are often > 6 MB)
// Terrain classification (contributor-chosen). Legacy easy/moderate/hard rows
// are normalised for display on the front-end; new submissions use these.
const DIFFICULTIES = ["groomed", "rocky", "proper-mud"];
// Australian states/territories — the single source of truth for the State
// field. Region is free text; the map's filter dropdowns are built from the
// distinct state/region values actually present in published routes.
const STATES = ["QLD", "NSW", "VIC", "TAS", "SA", "WA", "NT", "ACT"];

// Add columns introduced after the original schema. ALTER fails once the column
// exists, so each is best-effort — cheap and idempotent.
async function ensureSubmissionsSchema(env) {
  for (const col of ["state TEXT", "contributor_url TEXT", "series TEXT", "review_note TEXT", "series_version TEXT", "strava_route_url TEXT", "start_place TEXT"]) {
    try {
      await env.DB.prepare(`ALTER TABLE submissions ADD COLUMN ${col}`).run();
    } catch (_) {
      /* column already present */
    }
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const cors = corsHeaders(request, env);
    if (request.method === "OPTIONS") return new Response(null, { headers: cors });

    try {
      if (url.pathname === "/submit" && request.method === "POST") {
        // CORS headers alone do not stop a POST — the browser only uses them to
        // decide whether the CALLER may read the response, and a non-browser
        // client ignores them entirely. So the origin is checked server-side
        // before anything is written.
        if (!originAllowed(request, env)) {
          return json({ error: "Submissions are not accepted from this origin." }, 403, cors);
        }
        return submit(request, env, cors);
      }
      // Deliberately NOT behind originAllowed. See the note on subscribeEndpoint.
      if (url.pathname === "/subscribe" && request.method === "POST") {
        return subscribeEndpoint(request, env, cors);
      }
      // Not behind originAllowed either, for the same reason; it writes, so the
      // input is validated and stored at most once per email, product and size.
      if (url.pathname === "/preorder" && request.method === "POST") return preorderEndpoint(request, env, ctx, cors);
      if (url.pathname === "/admin/preorders" && request.method === "GET") return preordersPage(request, env);
      if (url.pathname === "/admin/preorders.csv" && request.method === "GET") return preordersCsv(request, env);
      if (url.pathname === "/email-check" && request.method === "GET") return emailCheck(url, cors);
      if (url.pathname === "/geo" && request.method === "GET") return geo(request, cors);
      if (url.pathname === "/weather" && request.method === "GET") return weather(url, ctx, cors);
      if (url.pathname === "/routes" && request.method === "GET") return routes(env, cors);
      if (url.pathname === "/events" && request.method === "GET") return eventsEndpoint(env, cors);
      if (url.pathname.startsWith("/file/") && request.method === "GET") return serveFile(url, env, cors);
      if (url.pathname.startsWith("/font/") && request.method === "GET") return serveFont(url, request, env);
      if (url.pathname === "/admin" && request.method === "GET") return adminPage(request, env);
      const adminPost = ADMIN_POSTS[url.pathname];
      if (adminPost && request.method === "POST") return adminSubmit(adminPost, request, env);
      return json({ error: "Not found" }, 404, cors);
    } catch (err) {
      return json({ error: err.message || "Server error" }, 500, cors);
    }
  },
};

/* ---------------- Admin form posts ----------------
   The admin page sends its forms in the background (see the script at the
   foot of adminHtml) with X-Admin-Fetch: 1, so a mistake never costs the
   form: the page stays put with every field and chosen file still filled
   in, and the reason shows in an error box. For those requests a success
   redirect comes back as JSON naming where to go, and anything that throws
   comes back as a readable error rather than a bare 500. A plain form post
   (no script) still gets the redirect, as before. */
const ADMIN_POSTS = {
  "/admin/action": adminAction,
  "/admin/edit": adminEdit,
  "/admin/route/create": adminRouteCreate,
  "/admin/route/starts": adminFillStarts,
  "/admin/event/save": adminEventSave,
  "/admin/event/delete": adminEventDelete,
  "/admin/famous/save": adminFamousSave,
  "/admin/famous/delete": adminFamousDelete,
};

async function adminSubmit(handler, request, env) {
  const viaScript = request.headers.get("X-Admin-Fetch") === "1";
  let res;
  try {
    res = await handler(request, env);
  } catch (err) {
    console.error("Admin save failed:", err);
    return json({ error: "Something went wrong saving that: " + (err && err.message ? err.message : String(err)) }, 500, {});
  }
  if (viaScript && res.status >= 300 && res.status < 400) {
    return json({ ok: true, redirect: res.headers.get("Location") || "/admin" }, 200, { "Cache-Control": "no-store" });
  }
  return res;
}

/* ---------------- Public: Klaviyo subscribe ----------------
   The GPX gate used to call a.klaviyo.com straight from the browser. Two
   things were wrong with that.

   First, a.klaviyo.com is on essentially every tracker blocklist. A rider with
   uBlock, Brave shields, a Pi-hole or AdGuard DNS never got the request off
   the device — the fetch rejected, the gate caught it, and all they saw was
   "something went wrong". Nothing reached us, so there was nothing to look at.

   Second, when Klaviyo DID answer with a validation error, the reason existed
   only in that one rider's console.

   Routing it through here fixes both: the browser only ever talks to
   map-api.bushriding.cc, which is our own domain and on nobody's blocklist,
   and any failure lands in the Worker log with Klaviyo's own wording AND comes
   back to the caller so the gate can say something useful.

   Still no private API key: /client/subscriptions authenticates with the
   public company id, which is what KLAVIYO_COMPANY_ID holds.

   NO ORIGIN ALLOWLIST HERE, on purpose. /submit has one because a submission
   writes moderation state we own. This writes nothing of ours — it hands an
   email to Klaviyo, which has its own abuse controls — and an Origin header is
   set by the browser, so anything that isn't a browser simply forges it. The
   check therefore stops honest riders (a Pages preview URL, the apex domain, a
   custom domain we forgot to list) and stops no one else. It cost us a
   working signup form once already. /routes and /events are open for the same
   reason. */
/* Klaviyo pins behaviour to a dated revision header, and the shape of this
   endpoint has moved. On 2024-10-15 the profile resource has no `subscriptions`
   field, and sending one is a hard 400:

     'subscriptions' is not a valid field for the resource 'profile'.

   Current revisions do accept it, and it is how you state explicit email
   marketing consent. So: ask for a current revision, and send the consent.

   The retry below exists because the exact revision that introduced it is not
   something we can verify from here, and being wrong costs a broken signup
   form. If Klaviyo says the field is unknown, we send the same request without
   it — the client endpoint records consent on its own in that case — and log
   which shape won, so production tells us the answer instead of us guessing. */
const KLAVIYO_REVISION = "2025-07-15";

/* ── Pre-orders (Dec 2026) ───────────────────────────────────────────────
   The store's sold-out products take a pre-order: a size and an email, no
   payment (theme: snippets/alp-preorder). The theme also signs the email up
   as a Shopify customer tagged pre-order, but Shopify's storefront form
   only creates customers: an email that's already one (most of the
   waitlist) gets nothing. So every pre-order is kept here too, the list
   that has everyone, at /admin/preorders (and .csv).

   One row per email + product + variant: sending the same pre-order again
   bumps `times` and `updated_at` instead of adding rows, which also keeps a
   form-filling bot from growing the table past one row per address. */
async function ensurePreordersTable(env) {
  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS preorders (
       email      TEXT NOT NULL,
       product    TEXT NOT NULL,
       variant    TEXT NOT NULL,
       title      TEXT,
       options    TEXT,
       source     TEXT,
       page       TEXT,
       created_at TEXT NOT NULL,
       updated_at TEXT NOT NULL,
       times      INTEGER NOT NULL DEFAULT 1,
       PRIMARY KEY (email, product, variant)
     )`
  ).run();
}

function clip(v, n) {
  return (v == null ? "" : String(v)).replace(/[\u0000-\u001f]/g, " ").trim().slice(0, n);
}

/* ── Can this domain take email? (Jan 2027) ──────────────────────────────
   name@gmail.con is shaped like an email, so every form let it in. This asks
   public DNS whether the domain has a mail server (MX), or failing that an
   address, which mail falls back to. Only a definite "no" refuses: if DNS is
   slow or errors, the email is allowed. Only the domain is sent, never the
   address. GET /email-check?domain= is the same question for the store's
   forms, which post straight to Shopify (theme: alpine.js, Email check). */
async function dnsAnswers(name, type) {
  const r = await fetch(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(name)}&type=${type}`, {
    headers: { Accept: "application/dns-json" },
    signal: AbortSignal.timeout(1500),
    cf: { cacheTtl: 3600, cacheEverything: true },
  });
  if (!r.ok) throw new Error(`DNS ${r.status}`);
  const d = await r.json();
  if (d.Status === 3) return null; // no such domain
  if (d.Status !== 0) throw new Error(`DNS status ${d.Status}`);
  return d.Answer || [];
}

async function takesEmail(domain) {
  const name = String(domain || "").toLowerCase().replace(/\.$/, "");
  if (name.length > 253 || !/^([a-z0-9-]{1,63}\.)+[a-z][a-z0-9-]{1,62}$/.test(name)) return false;
  try {
    const mx = await dnsAnswers(name, "MX");
    if (mx === null) return false;
    const servers = mx.filter((a) => a.type === 15);
    // "0 ." is how a domain says it takes no email at all.
    if (servers.length) return servers.some((a) => !/^\d+\s+\.$/.test(String(a.data).trim()));
    for (const [type, code] of [["A", 1], ["AAAA", 28]]) {
      const found = await dnsAnswers(name, type);
      if (found && found.some((a) => a.type === code)) return true;
    }
    return false;
  } catch (err) {
    console.warn("Email check skipped:", err && err.message);
    return true;
  }
}

async function emailCheck(url, cors) {
  const ok = await takesEmail(url.searchParams.get("domain"));
  return json({ ok }, 200, { ...cors, "Cache-Control": "public, max-age=3600" });
}

/* ── Pre-orders → Klaviyo (Jan 2027) ─────────────────────────────────────
   Everyone who pre-orders joins the club (Klaviyo's Email List) and is marked
   with what they picked. This goes from here, not through Shopify, because
   Shopify's form does nothing for an email that's already a customer.

   - An event, "Pre-ordered", with the product and size.
   - A profile property, "Pre-orders": everything this email has picked, e.g.
     ["womens-dustgrid-cargo-shorts: M / Black"], read back from our own table
     so a second pair adds to the first. The launch email and the "Pre-orders,
     not bought yet" segment read it. Shopify's tags hold no sizes.
   - A subscription to the club list. Klaviyo keys people on their email, so
     someone Shopify also syncs is the same profile, and the welcome series
     never runs twice for one person.

   It runs after the answer has gone, so a slow Klaviyo never holds up the
   form, and the pre-order is stored whatever happens here. The form is public,
   so Klaviyo only hears about ones sent from the store's own pages, and past
   PREORDER_HOURLY in an hour we store but stop telling it: a bot can't use the
   form to send strangers the welcome emails. Anyone skipped is still on
   /admin/preorders, and the log says so. */
const PREORDER_HOURLY = 60;

async function preorderToKlaviyo(env, email, order) {
  const companyId = (env.KLAVIYO_CLUB_COMPANY_ID || "").trim();
  const listId = (env.KLAVIYO_CLUB_LIST_ID || "").trim();
  if (!companyId || !listId) return;
  try {
    const since = new Date(Date.now() - 3600 * 1000).toISOString();
    const recent = await env.DB.prepare("SELECT COUNT(*) AS n FROM preorders WHERE updated_at > ?").bind(since).first();
    if (recent && recent.n > PREORDER_HOURLY) {
      console.error(`Pre-order not sent to Klaviyo: ${recent.n} in the last hour`);
      return;
    }
    const mine = await env.DB.prepare("SELECT product, variant FROM preorders WHERE email = ? ORDER BY created_at").bind(email).all();
    const all = (mine.results || []).map((r) => `${r.product}: ${r.variant}`);

    const res = await fetch(`https://a.klaviyo.com/client/events?company_id=${encodeURIComponent(companyId)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", revision: KLAVIYO_REVISION },
      body: JSON.stringify({
        data: {
          type: "event",
          attributes: {
            // The same pair sent twice is one event.
            unique_id: `${email}|${order.product}|${order.variant}`,
            properties: { Product: order.product, Variant: order.variant },
            metric: { data: { type: "metric", attributes: { name: "Pre-ordered" } } },
            profile: { data: { type: "profile", attributes: { email, properties: { "Pre-orders": all } } } },
          },
        },
      }),
    });
    if (!res.ok) console.error("Klaviyo refused the pre-order event:", res.status, (await res.text()).slice(0, 300));

    const sub = await postSubscription(companyId, listId, email, true, { custom: "Pre-order form" });
    if (!sub.ok) console.error("Klaviyo refused the pre-order subscription:", sub.status, sub.detail);
  } catch (err) {
    console.error("Pre-order not sent to Klaviyo:", err && err.message);
  }
}

async function preorderEndpoint(request, env, ctx, cors) {
  let body = {};
  try {
    body = await request.json();
  } catch (_) {
    /* not JSON: fails the checks below */
  }
  const email = clip(body.email, 200).toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || !(await takesEmail(email.split("@").pop()))) {
    return json({ error: "That email doesn't look right." }, 400, cors);
  }
  const product = clip(body.product, 100).toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]*$/.test(product)) return json({ error: "Unknown product." }, 400, cors);

  const options = {};
  if (body.options && typeof body.options === "object" && !Array.isArray(body.options)) {
    for (const [k, v] of Object.entries(body.options).slice(0, 4)) {
      const key = clip(k, 40), val = clip(v, 40);
      if (key && val) options[key] = val;
    }
  }
  const extra = Array.isArray(body.extra) ? body.extra.slice(0, 4).map((x) => clip(x, 40)).filter(Boolean) : [];
  if (!Object.keys(options).length) return json({ error: "Pick a size first." }, 400, cors);
  const variant = Object.values(options).concat(extra).join(" / ");
  const now = new Date().toISOString();

  await ensurePreordersTable(env);
  await env.DB.prepare(
    `INSERT INTO preorders (email, product, variant, title, options, source, page, created_at, updated_at, times)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
     ON CONFLICT (email, product, variant) DO UPDATE SET
       updated_at = excluded.updated_at, times = preorders.times + 1,
       title = COALESCE(NULLIF(excluded.title, ''), preorders.title),
       source = excluded.source, page = excluded.page`
  )
    .bind(email, product, variant, clip(body.title, 120), JSON.stringify({ options, extra }),
      clip(body.source, 40), clip(body.page, 200), now, now)
    .run();
  if (fontOriginAllowed(request.headers.get("Origin"), env)) {
    ctx.waitUntil(preorderToKlaviyo(env, email, { product, variant }));
  }
  return json({ ok: true }, 200, cors);
}

// Sizes in wearing order, not alphabetical (L, M, S, XL, XS).
const SIZE_ORDER = ["XXS", "XS", "S", "M", "L", "XL", "XXL", "XXXL"];
function sizeRank(variant) {
  const i = SIZE_ORDER.indexOf(String(variant || "").split(" / ")[0].toUpperCase());
  return i < 0 ? 99 : i;
}

async function preorderRows(env) {
  await ensurePreordersTable(env);
  const { results } = await env.DB.prepare(
    "SELECT email, product, variant, title, source, created_at, updated_at, times FROM preorders ORDER BY created_at DESC LIMIT 5000"
  ).all();
  return results || [];
}

async function preordersPage(request, env) {
  if (!requireAuth(request, env)) return authChallenge();
  const rows = await preorderRows(env);
  const byProduct = new Map();
  for (const r of rows) {
    if (!byProduct.has(r.product)) byProduct.set(r.product, { title: "", sizes: new Map(), people: new Set() });
    const p = byProduct.get(r.product);
    if (!p.title && r.title) p.title = r.title;
    p.sizes.set(r.variant, (p.sizes.get(r.variant) || 0) + 1);
    p.people.add(r.email);
  }
  const day = (s) => (s || "").slice(0, 10);
  const totals = [...byProduct.entries()].map(([product, p]) => {
    p.product = product;
    const sizes = [...p.sizes.entries()].sort((a, b) => sizeRank(a[0]) - sizeRank(b[0]) || a[0].localeCompare(b[0]));
    return `<section><h2>${esc(p.title || p.product)} <span>${p.people.size} ${p.people.size === 1 ? "person" : "people"}</span></h2>
      <table class="sizes"><tr>${sizes.map(([v]) => `<th>${esc(v)}</th>`).join("")}</tr><tr>${sizes.map(([, n]) => `<td>${n}</td>`).join("")}</tr></table></section>`;
  }).join("");
  const list = rows.map((r) => `<tr><td>${esc(r.email)}</td><td>${esc(r.title || r.product)}</td><td>${esc(r.variant)}</td><td>${esc(r.source || "")}</td><td>${day(r.created_at)}</td><td>${r.times > 1 ? `${r.times}×, last ${day(r.updated_at)}` : ""}</td></tr>`).join("");
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Pre-orders — Bush Riding</title><style>
body{margin:0;padding:24px 18px 48px;font:15px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;color:#2f2f26;background:#fff;max-width:980px}
a{color:inherit} header{display:flex;flex-wrap:wrap;gap:12px 24px;align-items:baseline;margin-bottom:24px}
h1{margin:0;font-size:24px} h2{margin:28px 0 10px;font-size:18px} h2 span{font-weight:400;color:#66653f;font-size:15px}
table{border-collapse:collapse;width:100%} th,td{padding:8px 10px;border-bottom:1px solid #e4e3d4;text-align:left;font-variant-numeric:tabular-nums}
.sizes{width:auto} .sizes th,.sizes td{text-align:center;min-width:52px} .sizes td{font-size:20px;font-weight:600}
.list{margin-top:28px;font-size:14px} .list th{font-weight:600;color:#66653f} .empty{color:#66653f}
.btn{display:inline-block;padding:8px 14px;border:1px solid #4c4b3b;text-decoration:none;font-weight:600}
@media (max-width:640px){.list td:nth-child(4),.list th:nth-child(4){display:none}}
</style></head><body>
<header><h1>Pre-orders</h1><a href="/admin">← Admin</a>${rows.length ? `<a class="btn" href="/admin/preorders.csv">Download CSV</a>` : ""}</header>
${rows.length ? totals + `<table class="list"><tr><th>Email</th><th>Product</th><th>Size</th><th>From</th><th>First</th><th>Again</th></tr>${list}</table>`
  : `<p class="empty">No pre-orders yet. They appear here the moment someone joins a pre-order list on the store.</p>`}
</body></html>`;
  return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
}

async function preordersCsv(request, env) {
  if (!requireAuth(request, env)) return authChallenge();
  const rows = await preorderRows(env);
  const cell = (v) => {
    let s = String(v == null ? "" : v);
    if (/^[=+\-@]/.test(s)) s = "'" + s; // a spreadsheet would run it as a formula
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const head = ["email", "product", "title", "size", "source", "first", "last", "times"];
  const lines = [head.join(",")].concat(rows.map((r) =>
    [r.email, r.product, r.title, r.variant, r.source, r.created_at, r.updated_at, r.times].map(cell).join(",")));
  return new Response(lines.join("\n") + "\n", {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="preorders-${new Date().toISOString().slice(0, 10)}.csv"`,
      "Cache-Control": "no-store",
    },
  });
}

async function subscribeEndpoint(request, env, cors) {
  const companyId = (env.KLAVIYO_COMPANY_ID || "").trim();
  const listId = (env.KLAVIYO_LIST_ID || "").trim();
  if (!companyId || !listId) {
    console.error("Klaviyo not configured: KLAVIYO_COMPANY_ID / KLAVIYO_LIST_ID missing");
    return json({ error: "Subscriptions aren't configured yet." }, 500, cors);
  }

  let email = "";
  try {
    const body = await request.json();
    email = (body.email || "").toString().trim().slice(0, 200);
  } catch (_) {
    /* not JSON — treated as a missing email below */
  }
  if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || !(await takesEmail(email.split("@").pop()))) {
    return json({ error: "That email doesn't look right." }, 400, cors);
  }

  // Attempt 1 states consent explicitly. Attempt 2 drops it, for a revision
  // whose profile resource doesn't know the field.
  const first = await postSubscription(companyId, listId, email, true);
  if (first.ok) return json({ ok: true }, 200, cors);

  const unknownField = /not a valid field/i.test(first.detail) && /subscriptions/i.test(first.detail);
  if (unknownField) {
    console.warn(`Klaviyo rejected 'subscriptions' at revision ${KLAVIYO_REVISION}; retrying without it`);
    const second = await postSubscription(companyId, listId, email, false);
    if (second.ok) {
      // Worth knowing: it means this account's endpoint takes the older shape
      // and KLAVIYO_REVISION can be pinned back down to match.
      console.warn("Klaviyo accepted the subscription WITHOUT the consent object — pin the revision to match");
      return json({ ok: true }, 200, cors);
    }
    return failed(second, request, cors);
  }

  return failed(first, request, cors);
}

// One POST to Klaviyo. Returns { ok, status, detail } rather than throwing, so
// the caller can decide whether a failure is worth a second shape.
async function postSubscription(companyId, listId, email, withConsent, from) {
  const attributes = { email };
  if (!from) attributes.properties = { source: "routes_map" };
  if (withConsent) {
    attributes.subscriptions = { email: { marketing: { consent: "SUBSCRIBED" } } };
  }
  const payload = {
    data: {
      type: "subscription",
      attributes: {
        custom_source: from ? from.custom : "Bush Riding Map — GPX download",
        profile: { data: { type: "profile", attributes } },
      },
      relationships: { list: { data: { type: "list", id: listId } } },
    },
  };

  let res;
  try {
    res = await fetch(`https://a.klaviyo.com/client/subscriptions?company_id=${encodeURIComponent(companyId)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", revision: KLAVIYO_REVISION },
      body: JSON.stringify(payload),
    });
  } catch (err) {
    console.error("Klaviyo unreachable:", err.message);
    return { ok: false, status: 0, detail: "Couldn't reach the mailing list just now." };
  }

  // 202 Accepted is the success case and carries no body.
  if (res.status === 202 || res.ok) return { ok: true, status: res.status, detail: "" };

  let detail = "";
  try {
    const err = await res.json();
    detail = (err.errors || []).map((e) => e.detail || e.title).filter(Boolean).join("; ");
  } catch (_) {
    detail = await res.text().catch(() => "");
  }
  return { ok: false, status: res.status, detail };
}

// Goes to `wrangler tail` / the Cloudflare dashboard log, so a bad payload is
// never again something only the rider can see. The origin is in there because
// "which site was this even sent from" was the answer we needed one round ago
// and didn't have.
function failed(result, request, cors) {
  console.error(
    "Klaviyo subscribe failed",
    result.status,
    result.detail,
    "revision=" + KLAVIYO_REVISION,
    "origin=" + (request.headers.get("Origin") || "none")
  );
  return json({ error: result.detail || `Klaviyo returned ${result.status}.`, status: result.status }, 502, cors);
}

/* ---------------- Public: submit ---------------- */
/* Where a route starts, in words — "Mount Glorious Rd, Mount Glorious" — for
   the card's "Start" line above "Navigate to start". Looked up ONCE, when the
   route is added, from its start coordinate via OpenStreetMap's Nominatim,
   and stored (start_place), so a rider opening a card never triggers a
   lookup. That's also what Nominatim's usage policy asks for: an identifying
   User-Agent, at most one request a second, and results cached rather than
   re-requested. The map already credits OpenStreetMap.

   Never blocks anything: a slow or failed lookup returns "" and the card
   falls back to the route's region. Moderation can overwrite the result by
   hand ("Ferny Grove Station car park" beats a street name). GEOCODE_URL can
   point it at another Nominatim-compatible server. */
async function reverseGeocode(env, lat, lng) {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return "";
  const base = ((env && env.GEOCODE_URL) || "https://nominatim.openstreetmap.org").replace(/\/$/, "");
  const url = `${base}/reverse?format=jsonv2&zoom=17&addressdetails=1&accept-language=en-AU&lat=${lat.toFixed(6)}&lon=${lng.toFixed(6)}`;
  try {
    const res = await fetch(url, {
      headers: { "User-Agent": "BushMap/1.0 (+https://map.bushriding.cc)", Accept: "application/json" },
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) return "";
    return placeLabel((await res.json()).address || {});
  } catch (_) {
    return "";
  }
}
// "Road, Suburb" from a Nominatim address. Either half on its own if that's
// all there is; "" when neither (the card then shows the region).
function placeLabel(a) {
  const road = (a.road || a.track || a.path || a.footway || a.cycleway || "").trim();
  const where = (a.suburb || a.village || a.town || a.hamlet || a.city_district || a.city || a.locality || "").trim();
  const shortRoad = road
    .replace(/\bRoad$/, "Rd").replace(/\bStreet$/, "St").replace(/\bAvenue$/, "Ave")
    .replace(/\bDrive$/, "Dr").replace(/\bHighway$/, "Hwy").replace(/\bParade$/, "Pde");
  return [shortRoad, where && where !== shortRoad ? where : ""].filter(Boolean).join(", ").slice(0, 120);
}
// A hand-typed start label from moderation: plain text, one line.
function cleanStartPlace(v) {
  return (v || "").toString().replace(/\s+/g, " ").trim().slice(0, 120);
}

/* Optional link to the same route on Strava. Shown on the route card as an
   "Open in Strava" button, which opens the Strava app on a phone, so a rider
   can save the route there. It's a plain link: nothing is fetched from
   Strava and no Strava data is stored, which keeps it clear of the Strava
   API terms (data from the API can only be shown to the athlete it came
   from).

   ROUTE links only. Accepted:
     https://www.strava.com/routes/<id>   (strava.com and www., http or https)
     https://strava.app.link/<code>       (the app's own share links)
   The app's share links can't be told apart from activity share links, so
   they're accepted and flagged in moderation. Activity links are refused
   with directions: they're often private or followers-only, so the button
   would fail for most riders, and they expose the rider's start point.
   Returns the cleaned URL, "" for blank, or { error }. */
function cleanStravaRouteUrl(raw) {
  const v = (raw || "").toString().trim().slice(0, 300);
  if (!v) return "";
  let u;
  try { u = new URL(/^https?:\/\//i.test(v) ? v : "https://" + v); } catch (_) {
    return { error: "That Strava link doesn't look like a web address." };
  }
  const host = u.hostname.toLowerCase();
  if (host === "strava.com" || host === "www.strava.com") {
    const route = u.pathname.match(/^\/routes\/(\d+)\/?$/);
    if (route) return `https://www.strava.com/routes/${route[1]}`;
    if (/^\/activities\//.test(u.pathname)) {
      return { error: "That's a Strava activity link. Save the ride as a route in Strava first, then share the route's link (strava.com/routes/…)." };
    }
    return { error: "Use a Strava route link — it looks like strava.com/routes/…" };
  }
  if (host === "strava.app.link") return `https://strava.app.link${u.pathname}`;
  return { error: "Use a Strava route link — it looks like strava.com/routes/…" };
}

async function submit(request, env, cors) {
  await ensureSubmissionsSchema(env);
  const form = await request.formData();
  const name = (form.get("name") || "").toString().trim();
  const region = (form.get("region") || "").toString().trim();
  const state = (form.get("state") || "").toString().trim().toUpperCase();
  const email = (form.get("email") || "").toString().trim();
  const contributor = (form.get("contributor") || "").toString().trim().slice(0, 120);
  const contributorUrl = (form.get("contributor_url") || "").toString().trim().slice(0, 300);
  const difficulty = (form.get("difficulty") || "").toString().trim().toLowerCase();
  const surface = (form.get("surface") || "").toString().trim().slice(0, 120);
  const description = (form.get("description") || "").toString().trim().slice(0, 4000);
  const series = (form.get("series") || "").toString().trim().slice(0, 80);
  const strava = cleanStravaRouteUrl(form.get("strava_route_url"));
  const gpxFile = form.get("gpx");
  const photoFile = form.get("photo");

  if (strava && strava.error) return json({ error: strava.error }, 400, cors);
  if (!name) return json({ error: "Route name is required." }, 400, cors);
  if (!region) return json({ error: "Region is required." }, 400, cors);
  if (!STATES.includes(state)) return json({ error: "A valid state is required." }, 400, cors);
  if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email))
    return json({ error: "A valid email is required." }, 400, cors);
  if (!DIFFICULTIES.includes(difficulty))
    return json({ error: "Terrain must be groomed, rocky or proper-mud." }, 400, cors);
  if (contributorUrl && !/^https?:\/\//i.test(contributorUrl))
    return json({ error: "The contributor link must start with http(s)://" }, 400, cors);
  if (!gpxFile || typeof gpxFile.text !== "function")
    return json({ error: "A GPX file is required." }, 400, cors);
  if (gpxFile.size > MAX_GPX) return json({ error: "GPX file too large (max 5 MB)." }, 400, cors);

  const xml = await gpxFile.text();
  let stats;
  try {
    stats = parseGpx(xml);
  } catch (e) {
    return json({ error: "Could not read that GPX: " + e.message }, 400, cors);
  }

  const id = slug(name) + "-" + rand(5);
  const gpxKey = `gpx/${id}.gpx`;
  await env.BUCKET.put(gpxKey, xml, { httpMetadata: { contentType: "application/gpx+xml" } });

  let photoKey = null;
  if (photoFile && typeof photoFile.arrayBuffer === "function" && photoFile.size > 0) {
    if (photoFile.size > MAX_PHOTO) return json({ error: "Photo too large (max 12 MB)." }, 400, cors);
    const type = photoFile.type || "image/jpeg";
    if (!/^image\//.test(type)) return json({ error: "Photo must be an image." }, 400, cors);
    photoKey = `photos/${id}.${type.includes("png") ? "png" : "jpg"}`;
    await env.BUCKET.put(photoKey, await photoFile.arrayBuffer(), { httpMetadata: { contentType: type } });
  }

  const startPlace = await reverseGeocode(env, stats.marker[1], stats.marker[0]);

  await env.DB.prepare(
    `INSERT INTO submissions
      (id, status, name, region, state, country, difficulty, surface, description, series,
       distance_km, elevation_gain_m, marker_lng, marker_lat, coords,
       gpx_key, photo_key, contributor, contributor_url, strava_route_url, start_place, email, created_at)
     VALUES (?, 'pending', ?, ?, ?, 'Australia', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(
      id, name, region, state, difficulty, surface, description, series,
      stats.distance_km, stats.elevation_gain_m, stats.marker[0], stats.marker[1],
      JSON.stringify(stats.coords), gpxKey, photoKey, contributor, contributorUrl, strava, startPlace || null, email,
      new Date().toISOString()
    )
    .run();

  return json({ ok: true, id, distance_km: stats.distance_km, elevation_gain_m: stats.elevation_gain_m }, 200, cors);
}

/* ---------------- Public: approved routes ---------------- */
/* Roughly where the visitor is, from Cloudflare's own IP lookup on this
   request (request.cf): city, state, coordinates, time zone. The store uses
   it for local weather and time and to put nearby routes first, so nobody
   is asked for their location. Nothing is stored or logged. City-level at
   best — phones on mobile data often show the carrier's capital city. */
function geo(request, cors) {
  const cf = request.cf || {};
  const lat = Number(cf.latitude), lon = Number(cf.longitude);
  const body = Number.isFinite(lat) && Number.isFinite(lon)
    ? {
        city: cf.city || "",
        region: cf.region || "",
        region_code: cf.regionCode || "",
        country: cf.country || "",
        lat, lon,
        tz: cf.timezone || "",
      }
    : null;
  return new Response(JSON.stringify(body), {
    headers: { "Content-Type": "application/json", "Cache-Control": "private, no-store", ...cors },
  });
}

// Current weather for the storefront header, fetched here rather than in the
// browser: answers are cached at the edge for 15 minutes per ~11 km square,
// Open-Meteo gets 4 seconds, and the page always gets a 200 — {t, code}, or
// null when there's no answer — so a slow weather service never shows up as
// a browser error on the store.
async function weather(url, ctx, cors) {
  const lat = Number(url.searchParams.get("lat"));
  const lon = Number(url.searchParams.get("lon"));
  const headers = { "Content-Type": "application/json", ...cors };
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) {
    return new Response("null", { headers: { ...headers, "Cache-Control": "no-store" } });
  }
  const la = lat.toFixed(1), lo = lon.toFixed(1);
  const key = new Request(`https://map-api.bushriding.cc/weather-cache?lat=${la}&lon=${lo}`);
  const cache = caches.default;
  const hit = await cache.match(key);
  if (hit) return new Response(await hit.text(), { headers: { ...headers, "Cache-Control": "public, max-age=600" } });
  let body = "null";
  try {
    const r = await fetch(
      `https://api.open-meteo.com/v1/forecast?latitude=${la}&longitude=${lo}&current=temperature_2m,weather_code&timezone=auto`,
      { signal: AbortSignal.timeout(4000) }
    );
    const d = r.ok ? await r.json() : null;
    const c = d && d.current;
    if (c && Number.isFinite(c.temperature_2m) && Number.isFinite(c.weather_code)) {
      body = JSON.stringify({ t: c.temperature_2m, code: c.weather_code });
      const put = cache.put(key, new Response(body, { headers: { "Cache-Control": "public, max-age=900" } }));
      if (ctx && ctx.waitUntil) ctx.waitUntil(put); else await put;
    }
  } catch (e) {
    // No weather; the header simply doesn't show it.
  }
  return new Response(body, { headers: { ...headers, "Cache-Control": body === "null" ? "no-store" : "public, max-age=600" } });
}

async function routes(env, cors) {
  await ensureSubmissionsSchema(env);
  await seedFamousEventsOnce(env); // promote known events to Famous Events (once)
  const { results } = await env.DB.prepare(
    `SELECT id, name, region, state, country, difficulty, surface, description, series, series_version,
            distance_km, elevation_gain_m, marker_lng, marker_lat, coords,
            photo_key, contributor, contributor_url, strava_route_url, start_place, created_at
       FROM submissions WHERE status = 'published' ORDER BY created_at DESC`
  ).all();

  // Famous-ride metadata (location / dates / event page) keyed by name, so a
  // route tagged with a series carries its event's details to the map.
  const famous = await famousByName(env).catch(() => new Map());

  const base = (env.PUBLIC_URL || "").replace(/\/$/, "");
  const features = (results || []).map((r) => {
    const series = (r.series || "").trim();
    const fr = series ? famous.get(series.toLowerCase()) : null;
    return {
      type: "Feature",
      geometry: { type: "LineString", coordinates: JSON.parse(r.coords) },
      properties: {
        id: r.id,
        name: r.name,
        marker: [r.marker_lng, r.marker_lat],
        region: r.region,
        state: r.state || "",
        country: r.country,
        distance_km: r.distance_km,
        elevation_gain_m: r.elevation_gain_m,
        terrain_difficulty: r.difficulty,
        surface: r.surface || "",
        series,
        series_version: (r.series_version || "").trim(),
        // Present only for routes that belong to a famous ride.
        famous_ride: fr
          ? { name: fr.name, location: fr.location || "", dates: fr.dates || "", url: fr.url || "", description: fr.description || "" }
          : null,
        gpx_url: `${base}/file/${r.gpx_key || "gpx/" + r.id + ".gpx"}`,
        photo_url: r.photo_key ? `${base}/file/${r.photo_key}` : "",
        description: r.description || "",
        // Full contributor name (shown as "Contributed by") + optional profile URL.
        contributed_by: (r.contributor || "").trim() || "Community",
        contributor_url: r.contributor_url || "",
        // Same route on Strava — the card's "Open in Strava" button. "" if none.
        strava_route_url: r.strava_route_url || "",
        // Where it starts, in words ("Mount Glorious Rd, Mount Glorious"). "" if unknown.
        start_place: r.start_place || "",
        source: "community",
        status: "published",
      },
    };
  });

  return json({ type: "FeatureCollection", features }, 200, {
    ...cors,
    // No caching: approvals must appear on the map immediately.
    "Cache-Control": "no-store",
  });
}

/* ---------------- Community Bush Ride events ----------------
   Events are stored in D1 and managed from /admin (create / edit / delete),
   mirroring the route moderation flow. data/events.geojson in the repo is only
   an initial seed (loaded once into D1) and the front-end's offline fallback. */
const EVENT_COLS = [
  "id", "name", "subtitle", "date_iso", "date_display", "time", "meeting_point",
  "pace", "strava_url", "interested_count", "route_id", "description", "kit_note",
  "hero_key", "hero_ref", "status", "lng", "lat", "updated_at",
];

async function ensureEventsTable(env) {
  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS events (
       id TEXT PRIMARY KEY,
       name TEXT, subtitle TEXT, date_iso TEXT, date_display TEXT, time TEXT,
       meeting_point TEXT, pace TEXT, strava_url TEXT, interested_count INTEGER,
       route_id TEXT, description TEXT, kit_note TEXT, hero_key TEXT, hero_ref TEXT,
       status TEXT, lng REAL, lat REAL, updated_at TEXT
     )`
  ).run();
}

function eventUpsertSql() {
  const set = EVENT_COLS.filter((c) => c !== "id")
    .map((c) => `${c}=excluded.${c}`)
    .join(", ");
  return `INSERT INTO events (${EVENT_COLS.join(", ")})
          VALUES (${EVENT_COLS.map(() => "?").join(", ")})
          ON CONFLICT(id) DO UPDATE SET ${set}`;
}

async function upsertEvent(env, e) {
  const vals = EVENT_COLS.map((c) => (c === "updated_at" ? new Date().toISOString() : e[c] ?? null));
  await env.DB.prepare(eventUpsertSql()).bind(...vals).run();
}

// Seed D1 from the site's events.geojson the first time (empty table). Resolves
// each event's route by name against published community routes when possible.
//
// Seeding happens exactly ONCE (tracked by a marker), never "whenever the
// table is empty" — otherwise deleting the last event would immediately
// re-seed it from the geojson and the delete would never stick.
async function ensureMetaTable(env) {
  await env.DB.prepare(
    "CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT)"
  ).run();
}

async function seedEventsIfEmpty(env) {
  await ensureMetaTable(env);
  const marker = await env.DB.prepare("SELECT value FROM meta WHERE key='events_seeded'").first();
  if (marker) return; // already seeded once — respect deletions, even to empty

  // First run. If the table already holds events (seeded by the earlier
  // version), just record the marker and don't re-seed.
  const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM events").first();
  if (row && row.n > 0) {
    await env.DB.prepare(
      "INSERT OR REPLACE INTO meta (key, value) VALUES ('events_seeded', '1')"
    ).run();
    return;
  }

  const site = (env.SITE_URL || "https://map.bushriding.cc").replace(/\/$/, "");
  let fc;
  try {
    const res = await fetch(site + "/data/events.geojson", { cf: { cacheTtl: 0 } });
    if (!res.ok) return; // don't set the marker; retry next time
    fc = await res.json();
  } catch {
    return;
  }
  for (const f of fc.features || []) {
    const p = f.properties || {};
    const c = (f.geometry && f.geometry.coordinates) || [0, 0];
    let routeId = p.route_id || "";
    if (p.route_name) {
      const r = await env.DB.prepare(
        "SELECT id FROM submissions WHERE name=? AND status='published' LIMIT 1"
      )
        .bind(p.route_name)
        .first();
      if (r) routeId = r.id;
    }
    await upsertEvent(env, {
      id: p.id || "cbr-" + rand(6),
      name: p.name || "Community Bush Ride",
      subtitle: p.subtitle || "",
      date_iso: p.date_iso || "",
      date_display: p.date_display || "",
      time: p.time || "",
      meeting_point: p.meeting_point || "",
      pace: p.pace || "",
      strava_url: p.strava_url || "",
      interested_count: p.interested_count ?? 0,
      route_id: routeId,
      description: p.description || "",
      kit_note: p.kit_note || "",
      hero_key: null,
      hero_ref: p.hero_image || "",
      status: p.status === "past" ? "past" : "upcoming",
      lng: c[0],
      lat: c[1],
    });
  }
  await env.DB.prepare(
    "INSERT OR REPLACE INTO meta (key, value) VALUES ('events_seeded', '1')"
  ).run();
}

function eventFeature(r, base) {
  const heroBase = (base || "").replace(/\/$/, "");
  return {
    type: "Feature",
    geometry: { type: "Point", coordinates: [r.lng, r.lat] },
    properties: {
      id: r.id,
      name: r.name,
      subtitle: r.subtitle,
      date_iso: r.date_iso,
      date_display: r.date_display,
      time: r.time,
      meeting_point: r.meeting_point,
      pace: r.pace,
      strava_url: r.strava_url,
      interested_count: r.interested_count ?? 0,
      route_id: r.route_id,
      description: r.description,
      kit_note: r.kit_note,
      status: r.status || "upcoming",
      hero_image: r.hero_key ? `${heroBase}/file/${r.hero_key}` : r.hero_ref || "",
    },
  };
}

// Public: all events as a GeoJSON FeatureCollection. No-store so admin edits
// show on the map immediately.
async function eventsEndpoint(env, cors) {
  await ensureEventsTable(env);
  await seedEventsIfEmpty(env);
  const { results } = await env.DB.prepare("SELECT * FROM events ORDER BY date_iso").all();
  const base = (env.PUBLIC_URL || "").replace(/\/$/, "");
  const features = (results || []).map((r) => eventFeature(r, base));
  return json({ type: "FeatureCollection", features }, 200, { ...cors, "Cache-Control": "no-store" });
}

// Admin: create or edit an event (multipart form). An empty id creates a new
// event; the hero image is optional (upload to R2, or a filename/URL in
// hero_ref). Existing hero is preserved when neither is supplied.
async function adminEventSave(request, env) {
  if (!requireAuth(request, env)) return authChallenge();
  await ensureEventsTable(env);
  const form = await request.formData();
  const subtitle = (form.get("subtitle") || "").toString().trim().slice(0, 120);
  let id = (form.get("id") || "").toString().trim();
  if (!id) id = "cbr-" + slug(subtitle || "event") + "-" + rand(4);

  const cur = await env.DB.prepare("SELECT hero_key, hero_ref FROM events WHERE id=?").bind(id).first();
  let heroKey = cur ? cur.hero_key : null;
  let heroRef = cur ? cur.hero_ref : "";
  const refInput = (form.get("hero_ref") || "").toString().trim();
  if (refInput) {
    heroRef = refInput;
    heroKey = null; // an explicit reference replaces a prior upload
  }
  const heroFile = form.get("hero");
  if (heroFile && typeof heroFile.arrayBuffer === "function" && heroFile.size > 0) {
    if (heroFile.size > MAX_PHOTO) return json({ error: "Image too large (max 12 MB)." }, 400, corsHeaders());
    const type = heroFile.type || "image/jpeg";
    if (!/^image\//.test(type)) return json({ error: "Hero must be an image." }, 400, corsHeaders());
    heroKey = `events/${id}.${type.includes("png") ? "png" : "jpg"}`;
    await env.BUCKET.put(heroKey, await heroFile.arrayBuffer(), { httpMetadata: { contentType: type } });
    heroRef = ""; // upload wins
  }

  const routeId = (form.get("route_id") || "").toString().trim();
  let lng = parseFloat(form.get("lng"));
  let lat = parseFloat(form.get("lat"));
  // If coordinates are blank/invalid — or the null-island default (0,0) — fall
  // back to the linked route's location so the pin actually lands on the map.
  if (!Number.isFinite(lng) || !Number.isFinite(lat) || (lng === 0 && lat === 0)) {
    const pt = await resolveRoutePoint(env, routeId);
    if (pt) {
      lng = pt.lng;
      lat = pt.lat;
    } else {
      lng = Number.isFinite(lng) ? lng : 0;
      lat = Number.isFinite(lat) ? lat : 0;
    }
  }
  const count = parseInt(form.get("interested_count"), 10);
  await upsertEvent(env, {
    id,
    name: (form.get("name") || "Community Bush Ride").toString().trim().slice(0, 80),
    subtitle,
    date_iso: (form.get("date_iso") || "").toString().trim(),
    date_display: (form.get("date_display") || "").toString().trim().slice(0, 80),
    time: (form.get("time") || "").toString().trim().slice(0, 40),
    meeting_point: (form.get("meeting_point") || "").toString().trim().slice(0, 160),
    pace: (form.get("pace") || "").toString().trim().slice(0, 160),
    strava_url: (form.get("strava_url") || "").toString().trim().slice(0, 400),
    interested_count: Number.isFinite(count) && count >= 0 ? count : 0,
    route_id: routeId,
    description: (form.get("description") || "").toString().trim().slice(0, 2000),
    kit_note: (form.get("kit_note") || "").toString().trim().slice(0, 400),
    hero_key: heroKey,
    hero_ref: heroRef,
    status: (form.get("status") || "upcoming").toString() === "past" ? "past" : "upcoming",
    lng,
    lat,
  });
  return new Response(null, { status: 303, headers: { Location: "/admin#events" } });
}

// Resolve a meeting point [lng,lat] from a linked route: the community
// submission's marker (or first track point), else the curated routes.geojson.
async function resolveRoutePoint(env, routeId) {
  if (!routeId) return null;
  try {
    const r = await env.DB.prepare(
      "SELECT marker_lng, marker_lat, coords FROM submissions WHERE id=? AND status='published'"
    )
      .bind(routeId)
      .first();
    if (r) {
      if (Number.isFinite(r.marker_lng) && Number.isFinite(r.marker_lat)) {
        return { lng: r.marker_lng, lat: r.marker_lat };
      }
      if (r.coords) {
        const c = JSON.parse(r.coords);
        if (Array.isArray(c) && c.length) return { lng: c[0][0], lat: c[0][1] };
      }
    }
  } catch {
    /* fall through to curated */
  }
  try {
    const site = (env.SITE_URL || "https://map.bushriding.cc").replace(/\/$/, "");
    const res = await fetch(site + "/data/routes.geojson", { cf: { cacheTtl: 0 } });
    if (res.ok) {
      const fc = await res.json();
      const f = (fc.features || []).find((x) => x.properties && x.properties.id === routeId);
      if (f) {
        const m = f.properties.marker || (f.geometry && f.geometry.coordinates && f.geometry.coordinates[0]);
        if (m) return { lng: m[0], lat: m[1] };
      }
    }
  } catch {
    /* give up */
  }
  return null;
}

async function adminEventDelete(request, env) {
  if (!requireAuth(request, env)) return authChallenge();
  await ensureEventsTable(env);
  const form = await request.formData();
  const id = (form.get("id") || "").toString();
  const row = await env.DB.prepare("SELECT hero_key FROM events WHERE id=?").bind(id).first();
  if (row && row.hero_key) await env.BUCKET.delete(row.hero_key);
  await env.DB.prepare("DELETE FROM events WHERE id=?").bind(id).run();
  return new Response(null, { status: 303, headers: { Location: "/admin#events" } });
}

// Full event rows for the admin page.
async function loadEventList(env) {
  await ensureEventsTable(env);
  await seedEventsIfEmpty(env);
  const { results } = await env.DB.prepare("SELECT * FROM events ORDER BY date_iso").all();
  return results || [];
}

// Route <select> options for the admin event form: community (D1) + curated.
async function routeOptions(env) {
  const opts = [];
  try {
    const { results } = await env.DB.prepare(
      "SELECT id, name FROM submissions WHERE status='published' ORDER BY name"
    ).all();
    for (const r of results || []) opts.push({ id: r.id, name: `${r.name} (community)` });
  } catch {
    /* ignore */
  }
  const site = (env.SITE_URL || "https://map.bushriding.cc").replace(/\/$/, "");
  try {
    const res = await fetch(site + "/data/routes.geojson", { cf: { cacheTtl: 0 } });
    if (res.ok) {
      const fc = await res.json();
      for (const f of fc.features || []) opts.push({ id: f.properties.id, name: `${f.properties.name} (curated)` });
    }
  } catch {
    /* ignore */
  }
  return opts;
}

/* ---------------- Famous rides (admin-curated ride series) ----------------
   A famous ride is a well-known, usually annual event that offers several
   routes (e.g. Clarkes Gambit). It's a first-class entity with its own fields;
   routes join it by storing the famous ride's name in submissions.series. */
const FAMOUS_COLS = ["id", "name", "location", "dates", "url", "description", "hero_key", "hero_ref", "created_at"];

async function ensureFamousTable(env) {
  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS famous_rides (
       id TEXT PRIMARY KEY, name TEXT, location TEXT, dates TEXT, url TEXT,
       description TEXT, hero_key TEXT, hero_ref TEXT, created_at TEXT
     )`
  ).run();
}

async function loadFamousList(env) {
  await ensureFamousTable(env);
  const { results } = await env.DB.prepare("SELECT * FROM famous_rides ORDER BY name").all();
  return results || [];
}

// One-time: promote the known multi-route events to Famous Events and tag their
// routes. Every route in these sets is named "<Event> …", so we match by name.
// Idempotent (only tags routes with no series yet; never overwrites the event's
// location/dates), and guarded by a meta flag so it runs once. Location/dates
// are left blank for the admin to fill in the moderation tab.
const FAMOUS_SEED = [
  { name: "Gravelista", like: "gravelista%" },
  { name: "Clarkes Gambit", like: "clarkes gambit%" },
  { name: "Noosa Enduro", like: "noosa enduro%" },
];
let famousSeeded = false; // in-memory short-circuit within a worker instance
async function seedFamousEventsOnce(env) {
  if (famousSeeded) return;
  try {
    await ensureMetaTable(env);
    const done = await env.DB.prepare("SELECT value FROM meta WHERE key='famous_seeded_v1'").first();
    if (done) {
      famousSeeded = true;
      return;
    }
    await ensureFamousTable(env);
    await ensureSubmissionsSchema(env);
    let tagged = 0;
    for (const e of FAMOUS_SEED) {
      const id = "fr-" + slug(e.name);
      await env.DB.prepare(
        `INSERT INTO famous_rides (id, name, location, dates, url, description, hero_key, hero_ref, created_at)
         VALUES (?, ?, '', '', '', '', NULL, '', ?)
         ON CONFLICT(id) DO NOTHING`
      ).bind(id, e.name, new Date().toISOString()).run();
      const r = await env.DB.prepare(
        "UPDATE submissions SET series=? WHERE (series IS NULL OR series='') AND lower(name) LIKE ?"
      ).bind(e.name, e.like).run();
      tagged += (r.meta && r.meta.changes) || 0;
    }
    await env.DB.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('famous_seeded_v1', '1')").run();
    famousSeeded = true;
    if (tagged > 0) await triggerRebuild(env);
  } catch (_) {
    /* best-effort — never block the request */
  }
}

// name -> row, for enriching routes and for the route-edit dropdown.
async function famousByName(env) {
  const map = new Map();
  for (const r of await loadFamousList(env)) map.set((r.name || "").toLowerCase(), r);
  return map;
}

async function adminFamousSave(request, env) {
  if (!requireAuth(request, env)) return authChallenge();
  await ensureFamousTable(env);
  const form = await request.formData();
  const name = (form.get("name") || "").toString().trim().slice(0, 80);
  if (!name) return json({ error: "A name is required" }, 400, corsHeaders());
  const url = (form.get("url") || "").toString().trim().slice(0, 400);
  if (url && !/^https?:\/\//i.test(url))
    return json({ error: "The event page URL must start with http(s)://" }, 400, corsHeaders());

  let id = (form.get("id") || "").toString().trim();
  if (!id) id = "fr-" + slug(name) + "-" + rand(4);

  const cur = await env.DB.prepare("SELECT name, hero_key, hero_ref, created_at FROM famous_rides WHERE id=?").bind(id).first();
  let heroKey = cur ? cur.hero_key : null;
  let heroRef = cur ? cur.hero_ref : "";
  const refInput = (form.get("hero_ref") || "").toString().trim();
  if (refInput) { heroRef = refInput; heroKey = null; }
  const heroFile = form.get("hero");
  if (heroFile && typeof heroFile.arrayBuffer === "function" && heroFile.size > 0) {
    if (heroFile.size > MAX_PHOTO) return json({ error: "Image too large (max 12 MB)." }, 400, corsHeaders());
    const type = heroFile.type || "image/jpeg";
    if (!/^image\//.test(type)) return json({ error: "Hero must be an image." }, 400, corsHeaders());
    heroKey = `famous/${id}.${type.includes("png") ? "png" : "jpg"}`;
    await env.BUCKET.put(heroKey, await heroFile.arrayBuffer(), { httpMetadata: { contentType: type } });
    heroRef = "";
  }

  // Renaming a famous ride re-points its member routes so links don't break.
  if (cur && cur.name && cur.name !== name) {
    await env.DB.prepare("UPDATE submissions SET series=? WHERE series=?").bind(name, cur.name).run();
  }

  const vals = {
    id, name,
    location: (form.get("location") || "").toString().trim().slice(0, 160),
    dates: (form.get("dates") || "").toString().trim().slice(0, 120),
    url,
    description: (form.get("description") || "").toString().trim().slice(0, 2000),
    hero_key: heroKey, hero_ref: heroRef,
    created_at: cur ? cur.created_at : new Date().toISOString(),
  };
  const set = FAMOUS_COLS.filter((c) => c !== "id").map((c) => `${c}=excluded.${c}`).join(", ");
  await env.DB.prepare(
    `INSERT INTO famous_rides (${FAMOUS_COLS.join(", ")}) VALUES (${FAMOUS_COLS.map(() => "?").join(", ")})
     ON CONFLICT(id) DO UPDATE SET ${set}`
  ).bind(...FAMOUS_COLS.map((c) => vals[c] ?? null)).run();

  await triggerRebuild(env);
  return new Response(null, { status: 303, headers: { Location: "/admin#famous" } });
}

async function adminFamousDelete(request, env) {
  if (!requireAuth(request, env)) return authChallenge();
  await ensureFamousTable(env);
  const form = await request.formData();
  const id = (form.get("id") || "").toString();
  const row = await env.DB.prepare("SELECT name, hero_key FROM famous_rides WHERE id=?").bind(id).first();
  if (row) {
    if (row.hero_key) await env.BUCKET.delete(row.hero_key);
    // Ungroup its routes (they stay, just become standalone community routes).
    if (row.name) await env.DB.prepare("UPDATE submissions SET series='' WHERE series=?").bind(row.name).run();
  }
  await env.DB.prepare("DELETE FROM famous_rides WHERE id=?").bind(id).run();
  await triggerRebuild(env);
  return new Response(null, { status: 303, headers: { Location: "/admin#famous" } });
}

// Admin: create a community route directly (skips the public submit form). Same
// GPX parsing as /submit, but publishes immediately and allows a series tag.
/* Fill in start labels for routes that don't have one yet (NULL: added
   before this existed, or the lookup at submit time failed). A lookup that
   comes back empty is stored as '' so the next press moves on instead of
   retrying the same remote spots forever — set those by hand. Spaced 1.1 s apart for Nominatim's
   one-a-second limit, and capped per press so a big backlog can't run into
   the Worker's subrequest limit — press again for the next batch. */
async function adminFillStarts(request, env) {
  if (!requireAuth(request, env)) return authChallenge();
  await ensureSubmissionsSchema(env);
  const { results } = await env.DB.prepare(
    `SELECT id, marker_lat, marker_lng FROM submissions
      WHERE start_place IS NULL AND marker_lat IS NOT NULL
      ORDER BY (status='published') DESC, created_at DESC LIMIT 25`
  ).all();
  let filled = 0;
  for (const [i, r] of (results || []).entries()) {
    if (i) await new Promise((res) => setTimeout(res, 1100));
    const place = await reverseGeocode(env, r.marker_lat, r.marker_lng);
    await env.DB.prepare("UPDATE submissions SET start_place=? WHERE id=?").bind(place || "", r.id).run();
    if (place) filled++;
  }
  if (filled) await triggerRebuild(env);
  return new Response(null, { status: 303, headers: { Location: `/admin?starts=${filled}-of-${(results || []).length}#routes` } });
}

async function adminRouteCreate(request, env) {
  if (!requireAuth(request, env)) return authChallenge();
  await ensureSubmissionsSchema(env);
  const form = await request.formData();
  const name = (form.get("name") || "").toString().trim();
  const region = (form.get("region") || "").toString().trim();
  const state = (form.get("state") || "").toString().trim().toUpperCase();
  let difficulty = (form.get("difficulty") || "").toString().trim().toLowerCase();
  if (!DIFFICULTIES.includes(difficulty)) difficulty = "rocky";
  const surface = (form.get("surface") || "").toString().trim().slice(0, 120);
  const description = (form.get("description") || "").toString().trim().slice(0, 4000);
  const series = (form.get("series") || "").toString().trim().slice(0, 80);
  const seriesVersion = (form.get("series_version") || "").toString().trim().slice(0, 40);
  const contributor = (form.get("contributor") || "").toString().trim().slice(0, 120);
  const contributorUrl = (form.get("contributor_url") || "").toString().trim().slice(0, 300);
  const email = (form.get("email") || "").toString().trim().slice(0, 200);
  const strava = cleanStravaRouteUrl(form.get("strava_route_url"));
  const gpxFile = form.get("gpx");

  if (strava && strava.error) return json({ error: strava.error }, 400, corsHeaders());
  if (!name || !region) return json({ error: "Name and region are required" }, 400, corsHeaders());
  if (!gpxFile || typeof gpxFile.text !== "function") return json({ error: "A GPX file is required" }, 400, corsHeaders());
  if (gpxFile.size > MAX_GPX) return json({ error: "GPX file too large (max 5 MB)" }, 400, corsHeaders());

  const xml = await gpxFile.text();
  let stats;
  try { stats = parseGpx(xml); } catch (e) { return json({ error: "Could not read that GPX: " + e.message }, 400, corsHeaders()); }

  const id = slug(name) + "-" + rand(5);
  const gpxKey = `gpx/${id}.gpx`;
  await env.BUCKET.put(gpxKey, xml, { httpMetadata: { contentType: "application/gpx+xml" } });

  let photoKey = null;
  const photoFile = form.get("photo");
  if (photoFile && typeof photoFile.arrayBuffer === "function" && photoFile.size > 0) {
    if (photoFile.size > MAX_PHOTO) return json({ error: "Photo too large (max 12 MB)" }, 400, corsHeaders());
    const type = photoFile.type || "image/jpeg";
    if (!/^image\//.test(type)) return json({ error: "Photo must be an image" }, 400, corsHeaders());
    photoKey = `photos/${id}.${type.includes("png") ? "png" : "jpg"}`;
    await env.BUCKET.put(photoKey, await photoFile.arrayBuffer(), { httpMetadata: { contentType: type } });
  }

  await env.DB.prepare(
    `INSERT INTO submissions
      (id, status, name, region, state, country, difficulty, surface, description, series, series_version,
       distance_km, elevation_gain_m, marker_lng, marker_lat, coords,
       gpx_key, photo_key, contributor, contributor_url, strava_route_url, start_place, email, created_at)
     VALUES (?, 'published', ?, ?, ?, 'Australia', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(
    id, name, region, STATES.includes(state) ? state : null, difficulty, surface, description, series, seriesVersion,
    stats.distance_km, stats.elevation_gain_m, stats.marker[0], stats.marker[1],
    JSON.stringify(stats.coords), gpxKey, photoKey, contributor, contributorUrl, strava,
    cleanStartPlace(form.get("start_place")) || (await reverseGeocode(env, stats.marker[1], stats.marker[0])) || null,
    email, new Date().toISOString()
  ).run();

  await triggerRebuild(env);
  return new Response(null, { status: 303, headers: { Location: "/admin#routes" } });
}

/* ---------------- Public: serve a stored file ---------------- */
async function serveFile(url, env, cors) {
  const key = decodeURIComponent(url.pathname.replace(/^\/file\//, ""));
  // Licensed fonts live under fonts/ and only ever leave through /font/.
  if (key.startsWith("fonts/") || key.includes("..")) return json({ error: "Not found" }, 404, cors);
  const obj = await env.BUCKET.get(key);
  if (!obj) return json({ error: "Not found" }, 404, cors);
  const headers = new Headers(cors);
  obj.writeHttpMetadata(headers);
  headers.set("Cache-Control", "public, max-age=3600");
  return new Response(obj.body, { headers });
}

/* ---------------- Licensed web fonts ----------------
   Aktiv Grotesk is licensed (Dalton Maag "Host & Link"), and the licence
   requires that no other website can reference our copy. So it is NOT in the
   theme (the repo is public) and NOT on Shopify's CDN: it sits in R2 under
   fonts/ and comes out only here, and only to the store's own origins.

   Browsers fetch @font-face files in CORS mode and refuse a font from another
   origin unless the response names their origin — so answering only our own
   origins, and refusing everyone else outright, is the cross-origin blocking
   the licence asks for. FONT_ORIGINS (comma list) adds origins, e.g. the
   store's .myshopify.com domain so the theme editor preview gets the face.

   Upload: Cloudflare → R2 → bush-riding-map-routes → Upload, object name
   fonts/aktiv-grotesk-semibold.woff2 (any fonts/<name>.woff2 works). */
// The store's own domains: its address, and the myshopify.com one Shopify
// uses for theme previews and Lighthouse CI.
const FONT_ORIGINS = ["https://bushriding.cc", "https://www.bushriding.cc", "https://v3bbqm-xx.myshopify.com"];
function fontOriginAllowed(origin, env) {
  if (!origin) return false;
  const extra = ((env && env.FONT_ORIGINS) || "").split(",").map((o) => o.trim()).filter(Boolean);
  return FONT_ORIGINS.concat(extra).includes(origin);
}
async function serveFont(url, request, env) {
  const name = decodeURIComponent(url.pathname.replace(/^\/font\//, ""));
  if (!/^[a-z0-9-]+\.woff2$/.test(name)) return new Response("Not found", { status: 404 });
  const origin = request.headers.get("Origin");
  // No Origin (a direct download, curl) or someone else's site: refuse.
  if (!fontOriginAllowed(origin, env)) {
    return new Response("Forbidden", { status: 403, headers: { Vary: "Origin", "Cache-Control": "no-store" } });
  }
  const obj = await env.BUCKET.get("fonts/" + name);
  if (!obj) return new Response("Not found", { status: 404, headers: { "Access-Control-Allow-Origin": origin, Vary: "Origin" } });
  return new Response(obj.body, {
    headers: {
      "Content-Type": "font/woff2",
      "Access-Control-Allow-Origin": origin,
      Vary: "Origin",
      // Per-origin answers must not be shared across origins by a cache.
      "Cache-Control": "private, max-age=31536000, immutable",
      "Cross-Origin-Resource-Policy": "cross-origin",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

/* ---------------- Admin: moderation ---------------- */
function requireAuth(request, env) {
  const h = request.headers.get("Authorization") || "";
  const expected = "Basic " + btoa("admin:" + (env.ADMIN_TOKEN || ""));
  return env.ADMIN_TOKEN && h === expected;
}
function authChallenge() {
  return new Response("Authentication required", {
    status: 401,
    headers: { "WWW-Authenticate": 'Basic realm="Bush Riding Admin"' },
  });
}

async function adminPage(request, env) {
  if (!requireAuth(request, env)) return authChallenge();
  await ensureSubmissionsSchema(env);
  await seedFamousEventsOnce(env); // ensure the known Famous Events exist + tagged
  const { results } = await env.DB.prepare(
    `SELECT id, status, name, region, state, country, difficulty, surface, distance_km,
            elevation_gain_m, description, series, series_version, contributor, contributor_url, strava_route_url, start_place, email, coords,
            photo_key, review_note, created_at
       FROM submissions ORDER BY (status='pending') DESC, created_at DESC`
  ).all();
  const events = await loadEventList(env);
  const routeOpts = await routeOptions(env);
  const famous = await loadFamousList(env);
  const famousNames = famous.map((f) => f.name).filter(Boolean);
  // "Fill in missing start points" redirects back with ?starts=<filled>-of-<tried>.
  const starts = (new URL(request.url).searchParams.get("starts") || "").match(/^(\d+)-of-(\d+)$/);
  const notice = starts
    ? (+starts[2] === 0 ? "Nothing left to look up — any route still showing \"not set\" needs its start point typed in."
      : `Filled in ${starts[1]} of ${starts[2]} start point${+starts[2] === 1 ? "" : "s"}.${+starts[1] < +starts[2] ? " The rest couldn't be looked up — add them by hand in each route's edit form." : ""}`)
    : "";
  return new Response(adminHtml(results || [], events, routeOpts, famous, famousNames, notice), {
    // Never cache the admin panel — always reflect the latest deploy + data.
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
  });
}

async function adminAction(request, env) {
  if (!requireAuth(request, env)) return authChallenge();
  await ensureSubmissionsSchema(env);
  const form = await request.formData();
  const id = (form.get("id") || "").toString();
  const action = (form.get("action") || "").toString();
  const note = (form.get("note") || "").toString().trim().slice(0, 1000);
  const map = { approve: "published", reject: "rejected", pending: "pending" };
  if (action === "remove") {
    const row = await env.DB.prepare("SELECT gpx_key, photo_key FROM submissions WHERE id=?").bind(id).first();
    if (row) {
      if (row.gpx_key) await env.BUCKET.delete(row.gpx_key);
      if (row.photo_key) await env.BUCKET.delete(row.photo_key);
    }
    await env.DB.prepare("DELETE FROM submissions WHERE id=?").bind(id).run();
  } else if (map[action]) {
    // review_note is the message the contributor sees (esp. on rejection).
    // Approving/pending with a blank note clears any stale rejection message.
    await env.DB.prepare("UPDATE submissions SET status=?, reviewed_at=?, review_note=? WHERE id=?")
      .bind(map[action], new Date().toISOString(), note, id)
      .run();
  }
  // The published set changed — rebuild the static route pages.
  await triggerRebuild(env);
  return new Response(null, { status: 303, headers: { Location: "/admin" } });
}

// Regenerate the static /routes/** pages after a route changes, so a new/edited/
// removed route gets its page without a manual deploy. Two optional mechanisms;
// either works, both are best-effort and never block the admin:
//   • GITHUB_DISPATCH_TOKEN (+ GITHUB_REPO) — triggers the "Generate route pages"
//     GitHub Action, which generates + commits the pages (the default setup).
//   • PAGES_DEPLOY_HOOK — a Cloudflare Pages Deploy Hook (if you instead use the
//     Pages build command to generate at deploy).
async function triggerRebuild(env) {
  if (env.GITHUB_DISPATCH_TOKEN && env.GITHUB_REPO) {
    try {
      await fetch(`https://api.github.com/repos/${env.GITHUB_REPO}/dispatches`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${env.GITHUB_DISPATCH_TOKEN}`,
          Accept: "application/vnd.github+json",
          "User-Agent": "bush-riding-map",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ event_type: "routes-changed" }),
        signal: AbortSignal.timeout(5000),
      });
    } catch (_) {
      /* GitHub unreachable — the next deploy/schedule regenerates anyway */
    }
  }
  if (env.PAGES_DEPLOY_HOOK) {
    try {
      await fetch(env.PAGES_DEPLOY_HOOK, { method: "POST", signal: AbortSignal.timeout(5000) });
    } catch (_) {
      /* deploy hook unreachable — the next deploy/schedule regenerates anyway */
    }
  }
}

// Edit a route's metadata in place. Track geometry (coords/gpx) isn't touched
// here — re-submit for a new track. /routes is no-store so edits show on the
// map immediately.
async function adminEdit(request, env) {
  if (!requireAuth(request, env)) return authChallenge();
  await ensureSubmissionsSchema(env);
  const form = await request.formData();
  const id = (form.get("id") || "").toString();
  if (!id) return json({ error: "Missing id" }, 400, corsHeaders());

  const name = (form.get("name") || "").toString().trim();
  const region = (form.get("region") || "").toString().trim();
  const state = (form.get("state") || "").toString().trim().toUpperCase();
  const country = (form.get("country") || "").toString().trim() || "Australia";
  let difficulty = (form.get("difficulty") || "").toString().trim().toLowerCase();
  if (!DIFFICULTIES.includes(difficulty)) difficulty = "rocky";
  const surface = (form.get("surface") || "").toString().trim().slice(0, 120);
  const description = (form.get("description") || "").toString().trim().slice(0, 4000);
  const series = (form.get("series") || "").toString().trim().slice(0, 80);
  const seriesVersion = (form.get("series_version") || "").toString().trim().slice(0, 40);
  const contributor = (form.get("contributor") || "").toString().trim().slice(0, 120);
  const contributorUrl = (form.get("contributor_url") || "").toString().trim().slice(0, 300);
  const distance = parseFloat(form.get("distance_km"));
  const elevation = parseInt(form.get("elevation_gain_m"), 10);
  const strava = cleanStravaRouteUrl(form.get("strava_route_url"));
  let startPlace = cleanStartPlace(form.get("start_place"));

  if (strava && strava.error) return json({ error: strava.error }, 400, corsHeaders());
  if (!name || !region) return json({ error: "Name and region are required" }, 400, corsHeaders());

  // Blank start label: look it up again from the route's start point.
  if (!startPlace) {
    const pt = await env.DB.prepare("SELECT marker_lat, marker_lng FROM submissions WHERE id=?").bind(id).first();
    if (pt) startPlace = await reverseGeocode(env, pt.marker_lat, pt.marker_lng);
  }

  // Optional photo (hero) upload — lets an image be added or replaced after a
  // route is submitted. Existing photo is kept when no new file is provided.
  const cur = await env.DB.prepare("SELECT photo_key FROM submissions WHERE id=?").bind(id).first();
  let photoKey = cur ? cur.photo_key : null;
  const photoFile = form.get("photo");
  if (photoFile && typeof photoFile.arrayBuffer === "function" && photoFile.size > 0) {
    if (photoFile.size > MAX_PHOTO) return json({ error: "Photo too large (max 12 MB)." }, 400, corsHeaders());
    const type = photoFile.type || "image/jpeg";
    if (!/^image\//.test(type)) return json({ error: "Photo must be an image." }, 400, corsHeaders());
    photoKey = `photos/${id}.${type.includes("png") ? "png" : "jpg"}`;
    await env.BUCKET.put(photoKey, await photoFile.arrayBuffer(), { httpMetadata: { contentType: type } });
  }

  await env.DB.prepare(
    `UPDATE submissions
        SET name=?, region=?, state=?, country=?, difficulty=?, surface=?, description=?, series=?, series_version=?,
            contributor=?, contributor_url=?, strava_route_url=?, start_place=?, distance_km=?, elevation_gain_m=?, photo_key=?
      WHERE id=?`
  )
    .bind(
      name,
      region,
      STATES.includes(state) ? state : null,
      country,
      difficulty,
      surface,
      description,
      series,
      seriesVersion,
      contributor,
      contributorUrl,
      strava,
      startPlace || null,
      Number.isFinite(distance) ? distance : null,
      Number.isFinite(elevation) ? elevation : null,
      photoKey,
      id
    )
    .run();

  await triggerRebuild(env); // route content changed — regenerate its page
  return new Response(null, { status: 303, headers: { Location: "/admin" } });
}

/* ---------------- Helpers ---------------- */
function json(obj, status, cors) {
  return new Response(JSON.stringify(obj), {
    status: status || 200,
    headers: { "Content-Type": "application/json", ...(cors || {}) },
  });
}

/* Origins permitted to WRITE. Reads stay open — the route data is public and
   meant to be embeddable — but a submission mutates moderation state, so it is
   restricted to our own front ends.

   Configured via the ALLOWED_ORIGINS var (comma-separated). If it is unset the
   built-in list below applies, so a misconfigured deploy fails closed rather
   than silently accepting the world. */
const DEFAULT_ORIGINS = [
  "https://map.bushriding.cc",
  "https://bushriding.cc",
  "https://www.bushriding.cc",
];

function allowedOrigins(env) {
  const raw = (env && env.ALLOWED_ORIGINS) || "";
  const list = raw.split(",").map((o) => o.trim()).filter(Boolean);
  return list.length ? list : DEFAULT_ORIGINS;
}

function originAllowed(request, env) {
  const origin = request.headers.get("Origin");
  // No Origin header at all means a non-browser client (curl, a script). Those
  // are exactly what we do not want writing, so this fails closed.
  if (!origin) return false;
  return allowedOrigins(env).includes(origin);
}

function corsHeaders(request, env) {
  // Reads are public and credential-free, so GET stays open to any origin.
  // For a known front end we echo it back and Vary, which keeps caches honest.
  const origin = request && request.headers.get("Origin");
  const known = origin && allowedOrigins(env).includes(origin);
  return {
    "Access-Control-Allow-Origin": known ? origin : "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}

function slug(s) {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || "route";
}
function rand(n) {
  const a = "abcdefghijklmnopqrstuvwxyz0123456789";
  let s = "";
  for (let i = 0; i < n; i++) s += a[Math.floor(Math.random() * a.length)];
  return s;
}
function esc(s) {
  return (s || "").replace(/[<>&"]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;" }[c]));
}

// Tiny SVG sparkline of the route shape — gives a glance during moderation.
function coordsSvg(coordsJson) {
  let coords;
  try {
    coords = JSON.parse(coordsJson);
  } catch {
    return "";
  }
  if (!coords || coords.length < 2) return "";
  const xs = coords.map((c) => c[0]);
  const ys = coords.map((c) => c[1]);
  const minX = Math.min(...xs), maxX = Math.max(...xs), minY = Math.min(...ys), maxY = Math.max(...ys);
  const w = 160, h = 110, pad = 8;
  const sx = (maxX - minX) || 1e-6;
  const sy = (maxY - minY) || 1e-6;
  const pts = coords
    .map((c) => {
      const x = pad + ((c[0] - minX) / sx) * (w - 2 * pad);
      const y = h - pad - ((c[1] - minY) / sy) * (h - 2 * pad); // invert lat
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(" ");
  return `<svg width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><polyline points="${pts}" fill="none" stroke="#234a25" stroke-width="2"/></svg>`;
}

function adminHtml(rows, events = [], routeOpts = [], famous = [], famousNames = [], notice) {
  const pending = rows.filter((r) => r.status === "pending").length;
  // Dropdown of famous rides for tagging a route to one (shared by create + edit).
  const seriesSelect = (sel) =>
    `<select name="series"><option value="">— none —</option>${famousNames
      .map((n) => `<option value="${esc(n)}"${n === sel ? " selected" : ""}>${esc(n)}</option>`)
      .join("")}${
      sel && !famousNames.includes(sel)
        ? `<option value="${esc(sel)}" selected>${esc(sel)} (current)</option>`
        : ""
    }</select>`;
  const routeSelect = (sel) =>
    `<select name="route_id"><option value="">— none —</option>${routeOpts
      .map((o) => `<option value="${esc(o.id)}"${o.id === sel ? " selected" : ""}>${esc(o.name)}</option>`)
      .join("")}${
      sel && !routeOpts.some((o) => o.id === sel)
        ? `<option value="${esc(sel)}" selected>${esc(sel)} (current)</option>`
        : ""
    }</select>`;
  // One form covers both create (blank id) and edit (existing event).
  const eventForm = (e) => {
    const v = (k) => esc(e[k] != null ? String(e[k]) : "");
    const isNew = !e.id;
    return `
      <form method="POST" action="/admin/event/save" enctype="multipart/form-data" class="editform" style="margin-top:0">
        <input type="hidden" name="id" value="${v("id")}" />
        <label>Ride name (subtitle)<input name="subtitle" value="${v("subtitle")}" required /></label>
        <label>Status
          <select name="status">
            ${["upcoming", "past"]
              .map((s) => `<option value="${s}"${e.status === s ? " selected" : ""}>${s}</option>`)
              .join("")}
          </select>
        </label>
        <label>Date (ISO)<input name="date_iso" type="date" value="${v("date_iso")}" /></label>
        <label>Date (display)<input name="date_display" value="${v("date_display")}" placeholder="Saturday 2 August" /></label>
        <label>Time<input name="time" value="${v("time")}" placeholder="6:30am" /></label>
        <label>Meeting point<input name="meeting_point" value="${v("meeting_point")}" /></label>
        <label>Meet lng (optional)<input name="lng" type="number" step="any" value="${v("lng")}" placeholder="uses route location" /></label>
        <label>Meet lat (optional)<input name="lat" type="number" step="any" value="${v("lat")}" placeholder="uses route location" /></label>
        <label>Route ${routeSelect(e.route_id || "")}</label>
        <label>Interested<input name="interested_count" type="number" min="0" value="${e.interested_count ?? 0}" /></label>
        <label class="full">Strava event URL<input name="strava_url" value="${v("strava_url")}" placeholder="https://strava.app.link/…" /></label>
        <label class="full">Pace<input name="pace" value="${v("pace")}" /></label>
        <label class="full">Kit note<input name="kit_note" value="${v("kit_note")}" /></label>
        <label class="full">Description<textarea name="description" rows="3">${v("description")}</textarea></label>
        <label>Hero image (upload)<input name="hero" type="file" accept="image/*" /></label>
        <label>…or image filename/URL<input name="hero_ref" placeholder="leave blank to keep current" /></label>
        <button class="ok" type="submit">${isNew ? "Create event" : "Save changes"}</button>
      </form>`;
  };
  const eventCard = (e) => `
    <details class="card ${esc(e.status)}">
      <summary>
        <span class="cname">${esc(e.subtitle) || esc(e.id)}</span>
        <span class="badge">${esc(e.status)}</span>
        <span class="csub">${esc(e.date_display)} · ${e.interested_count ?? 0} interested</span>
      </summary>
      <div class="body">
      <div class="meta">
        <p class="sub">${esc(e.date_display)} · ${e.interested_count ?? 0} interested · route: ${esc(e.route_id) || "—"}</p>
        <details class="edit">
          <summary>Edit event</summary>
          ${eventForm(e)}
        </details>
        <form method="POST" action="/admin/event/delete" class="actions" style="margin-top:8px">
          <input type="hidden" name="id" value="${esc(e.id)}" />
          <button name="delete" value="1" class="danger" onclick="return confirm('Delete this event?')">Delete event</button>
        </form>
      </div>
      </div>
    </details>`;

  // Create a community route directly from moderation (skips the public form).
  const routeCreateForm = () => `
      <form method="POST" action="/admin/route/create" enctype="multipart/form-data" class="editform" style="margin-top:0">
        <label class="full">GPX file<input name="gpx" type="file" accept=".gpx,application/gpx+xml" required /></label>
        <label>Name<input name="name" required /></label>
        <label>Region<input name="region" required /></label>
        <label>State
          <select name="state"><option value="">—</option>${STATES.map((s) => `<option value="${s}">${s}</option>`).join("")}</select>
        </label>
        <label>Terrain
          <select name="difficulty">${DIFFICULTIES.map((d) => `<option value="${d}">${d}</option>`).join("")}</select>
        </label>
        <label>Surface<input name="surface" /></label>
        <label>Contributed by<input name="contributor" /></label>
        <label>Contributor link<input name="contributor_url" placeholder="Strava / RWGPS / website" /></label>
        <label class="full">Strava route link — adds an orange “Open in Strava” button to the card<input name="strava_route_url" placeholder="https://www.strava.com/routes/…" /></label>
        <label class="full">Start point — shown above “Navigate to start” (blank = looked up from the GPX start)<input name="start_place" maxlength="120" placeholder="e.g. Ferny Grove Station car park" /></label>
        <label class="full">Famous event${seriesSelect("")}</label>
        <label>Edition / year<input name="series_version" placeholder="e.g. 2026 (blank = current)" /></label>
        <label class="full">Description<textarea name="description" rows="6"></textarea></label>
        <label class="full">Photo<input name="photo" type="file" accept="image/*" /></label>
        <button class="ok" type="submit">Create &amp; publish route</button>
      </form>`;

  // Famous ride create/edit form + card.
  const famousForm = (fr) => {
    const v = (k) => esc(fr[k] != null ? String(fr[k]) : "");
    const isNew = !fr.id;
    return `
      <form method="POST" action="/admin/famous/save" enctype="multipart/form-data" class="editform" style="margin-top:0">
        <input type="hidden" name="id" value="${v("id")}" />
        <label class="full">Name<input name="name" value="${v("name")}" required placeholder="e.g. Clarkes Gambit" /></label>
        <label>Festival location<input name="location" value="${v("location")}" placeholder="e.g. Clare Valley, SA" /></label>
        <label>Dates held<input name="dates" value="${v("dates")}" placeholder="e.g. First weekend of October" /></label>
        <label class="full">Event page URL<input name="url" value="${v("url")}" placeholder="https://…" /></label>
        <label class="full">Description<textarea name="description" rows="4">${v("description")}</textarea></label>
        <label>Hero image (upload)<input name="hero" type="file" accept="image/*" /></label>
        <label>…or image URL<input name="hero_ref" placeholder="leave blank to keep" /></label>
        <button class="ok" type="submit">${isNew ? "Create famous event" : "Save changes"}</button>
      </form>`;
  };
  const memberCount = (name) => rows.filter((r) => (r.series || "") === name).length;
  const famousCard = (fr) => `
    <details class="card">
      <summary>
        <span class="cname">◆ ${esc(fr.name)}</span>
        <span class="badge badge--series">${memberCount(fr.name)} route${memberCount(fr.name) === 1 ? "" : "s"}</span>
        <span class="csub">${esc(fr.location)}${fr.dates ? " · " + esc(fr.dates) : ""}</span>
      </summary>
      <div class="body">
      <div class="meta">
        <details class="edit"><summary>Edit famous event</summary>${famousForm(fr)}</details>
        <form method="POST" action="/admin/famous/delete" class="actions" style="margin-top:8px">
          <input type="hidden" name="id" value="${esc(fr.id)}" />
          ${fr.url ? `<a class="link" href="${esc(fr.url)}" target="_blank" rel="noopener">event page ↗</a>` : ""}
          <button name="delete" value="1" class="danger" onclick="return confirm('Delete this famous event? Its routes stay but become standalone.')">Delete</button>
        </form>
      </div>
      </div>
    </details>`;

  const card = (r) => `
    <details class="card ${esc(r.status)}">
      <summary>
        <span class="cname">${esc(r.name)}</span>
        <span class="badge">${esc(r.status)}</span>
        ${r.series ? `<span class="badge badge--series">◆ ${esc(r.series)}</span>` : ""}
        <span class="csub">${esc(r.region)}${r.state ? ", " + esc(r.state) : ""} · ${r.distance_km} km</span>
      </summary>
      <div class="body">
      <div class="shape">${coordsSvg(r.coords)}</div>
      <div class="meta">
        <p class="sub">${esc(r.region)}${r.state ? ", " + esc(r.state) : ""} · ${esc(r.difficulty)} · ${r.distance_km} km · ${r.elevation_gain_m} m</p>
        <p class="desc">${esc(r.description) || "<em>no description</em>"}</p>
        <p class="by">by ${esc(r.contributor) || "—"}${r.contributor_url ? ` · <a href="${esc(r.contributor_url)}" target="_blank" rel="noopener">link</a>` : ""} · ${esc(r.email)} · ${esc((r.created_at || "").slice(0, 10))}</p>
        <p class="by">Start: ${r.start_place ? esc(r.start_place) : "<em>not set — the card shows the region</em>"}</p>
        ${r.strava_route_url ? `<p class="by">Strava: <a href="${esc(r.strava_route_url)}" target="_blank" rel="noopener">${esc(r.strava_route_url)}</a>${/strava\.app\.link/.test(r.strava_route_url) ? ` — <strong>app share link: open it and check it's a route, not an activity</strong>` : ""}</p>` : ""}
        <form method="POST" action="/admin/action" class="actions">
          <input type="hidden" name="id" value="${esc(r.id)}" />
          <input name="note" class="note-input" value="${esc(r.review_note)}" placeholder="Note to contributor (shown on rejection)" />
          <a class="link" href="/file/gpx/${esc(r.id)}.gpx">view gpx</a>
          ${r.status !== "published" ? `<button name="action" value="approve" class="ok">Approve</button>` : ""}
          ${r.status !== "rejected" ? `<button name="action" value="reject">Reject</button>` : ""}
          <button name="action" value="remove" class="danger" onclick="return confirm('Delete permanently?')">Delete</button>
        </form>
        <details class="edit">
          <summary>Edit details</summary>
          <form method="POST" action="/admin/edit" class="editform" enctype="multipart/form-data">
            <input type="hidden" name="id" value="${esc(r.id)}" />
            <label>Name<input name="name" value="${esc(r.name)}" required /></label>
            <label>Region<input name="region" value="${esc(r.region)}" required /></label>
            <label>State
              <select name="state">
                <option value=""${!r.state ? " selected" : ""}>—</option>
                ${STATES.map((s) => `<option value="${s}"${r.state === s ? " selected" : ""}>${s}</option>`).join("")}
              </select>
            </label>
            <label>Country<input name="country" value="${esc(r.country) || "Australia"}" /></label>
            <label>Terrain
              <select name="difficulty">
                ${DIFFICULTIES
                  .map((d) => `<option value="${d}"${r.difficulty === d ? " selected" : ""}>${d}</option>`)
                  .join("")}
              </select>
            </label>
            <label>Surface<input name="surface" value="${esc(r.surface)}" /></label>
            <label>Distance (km)<input name="distance_km" type="number" step="0.1" value="${r.distance_km ?? ""}" /></label>
            <label>Elevation (m)<input name="elevation_gain_m" type="number" step="1" value="${r.elevation_gain_m ?? ""}" /></label>
            <label>Contributed by<input name="contributor" value="${esc(r.contributor)}" /></label>
            <label>Contributor link<input name="contributor_url" value="${esc(r.contributor_url)}" placeholder="Strava / RWGPS / website" /></label>
            <label class="full">Strava route link — the orange “Open in Strava” button on the card (blank = “Full route page”)
              <input name="strava_route_url" value="${esc(r.strava_route_url)}" placeholder="https://www.strava.com/routes/…" />
            </label>
            <label class="full">Start point — shown above “Navigate to start” (clear it to look it up again from the GPX start)
              <input name="start_place" maxlength="120" value="${esc(r.start_place)}" placeholder="e.g. Ferny Grove Station car park" />
            </label>
            <label class="full">Famous event — group this route under a famous event pin on the map
              ${seriesSelect(r.series || "")}
              <span class="hint">Create famous events in the Famous Events tab first.</span>
            </label>
            <label>Edition / year<input name="series_version" value="${esc(r.series_version)}" placeholder="e.g. 2026 (blank = current)" /></label>
            <label class="full">Description (full write-up shown on the route page)<textarea name="description" rows="10">${esc(r.description)}</textarea></label>
            <label class="full">Photo — the hero image on the card &amp; route page (max 12 MB)
              <input name="photo" type="file" accept="image/*" />
              <span class="hint">${r.photo_key ? "A photo is set. Choose a new file to replace it; leave blank to keep it." : "No photo yet. Add one here."}</span>
            </label>
            <button class="ok" type="submit">Save changes</button>
          </form>
        </details>
      </div>
      </div>
    </details>`;
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Bush Riding — Moderation</title><style>
  body{font-family:system-ui,sans-serif;margin:0;background:#f4efe2;color:#2c2a24}
  /* Save errors (script at the foot of the page). Fixed, so it shows
     wherever the form was; the form underneath keeps everything typed. */
  .save-error{position:fixed;left:50%;top:16px;transform:translateX(-50%);z-index:100;width:min(520px,calc(100vw - 32px));box-sizing:border-box;background:#fff;border:1px solid #9b3a2f;border-left:5px solid #9b3a2f;border-radius:4px;box-shadow:0 8px 28px rgba(44,42,36,.22);padding:14px 16px}
  .save-error[hidden]{display:none}
  .save-error h2{margin:0 0 6px;font-size:15px;color:#9b3a2f}
  .save-error p{margin:0 0 6px;font-size:14px;line-height:1.45;white-space:pre-wrap}
  .save-error .keep{color:#5a5346;font-size:12px}
  .save-error button{margin-top:6px}
  button[aria-busy="true"]{opacity:.6;cursor:progress}
  header{padding:18px 24px;border-bottom:1px solid #d8cfb8;background:#fff}
  h1{font-size:18px;margin:0}
  .count{color:#6f7c53;font-size:13px}
  main{max-width:760px;margin:0 auto;padding:20px}
  /* Each route/event is a collapsed <details>; the summary is the row you
     click to expand. Collapsed by default keeps the list scannable. */
  .card{display:block;background:#fff;border:1px solid #d8cfb8;border-radius:4px;margin-bottom:8px;overflow:hidden}
  .card>summary{list-style:none;cursor:pointer;padding:12px 14px;display:flex;align-items:center;gap:8px;flex-wrap:wrap}
  .card>summary::-webkit-details-marker{display:none}
  .card>summary::before{content:"\\25B8";color:#8a8068;font-size:12px;flex:none}
  .card[open]>summary::before{content:"\\25BE"}
  .card>summary:hover{background:#faf7ee}
  .card>summary .cname{font-size:15px;font-weight:600;color:#2c2a24}
  .card>summary .csub{color:#8a8068;font-size:12px}
  .card.published{border-left:4px solid #234a25}
  .card.pending{border-left:4px solid #d7a21a}
  .card.rejected{opacity:.6}
  .card.upcoming{border-left:4px solid #c1572e}
  .card.past{opacity:.6;border-left:4px solid #8f8a7e}
  .card .body{display:flex;gap:16px;padding:0 14px 14px}
  /* An explicit display on a child overrides the closed-details hiding, so
     collapse it back ourselves. */
  .card:not([open])>.body{display:none}
  .shape{flex:0 0 160px}
  .meta{flex:1}
  h3{margin:0 0 4px;font-size:16px}
  .badge{font-size:10px;text-transform:uppercase;letter-spacing:.06em;background:#ece5d2;padding:2px 6px;border-radius:3px;color:#6f7c53}
  .badge--series{background:#ecdcef;color:#7a4a6d;text-transform:none;letter-spacing:0}
  .sub{margin:0 0 6px;color:#5a5346;font-size:13px}
  .desc{margin:0 0 6px;font-size:13px}
  .by{margin:0 0 10px;color:#8a8068;font-size:12px}
  .actions{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
  .note-input{flex:1 1 220px;min-width:180px;font:inherit;font-size:13px;padding:6px 8px;border:1px solid #d8cfb8;border-radius:3px}
  .actions .inline{display:flex;gap:8px;align-items:flex-end}
  .mini{display:flex;flex-direction:column;font-size:10px;text-transform:uppercase;letter-spacing:.05em;color:#8a8068;gap:3px}
  .mini input{font:inherit;font-size:13px;padding:5px 7px;border:1px solid #d8cfb8;border-radius:3px;width:80px}
  .tabs{display:flex;gap:6px;margin-top:12px}
  .tab{font:inherit;font-size:13px;font-weight:600;padding:8px 16px;border:1px solid #d8cfb8;background:#f4efe2;color:#6f7c53;border-radius:999px;cursor:pointer}
  .tab.is-active{background:#234a25;border-color:#234a25;color:#fff}
  .tabpanel[hidden]{display:none}
  button{font:inherit;font-size:13px;padding:6px 12px;border:1px solid #2c2a24;background:#fff;border-radius:3px;cursor:pointer}
  button.ok{background:#234a25;color:#fff;border-color:#234a25}
  button.danger{border-color:#9b3a2f;color:#9b3a2f}
  .link{font-size:12px;color:#6f7c53}
  .edit{margin-top:10px}
  .edit>summary{font-size:12px;color:#6f7c53;cursor:pointer}
  .editform{display:grid;grid-template-columns:1fr 1fr;gap:8px 12px;margin-top:10px;padding-top:10px;border-top:1px solid #ece5d2}
  .editform label{display:flex;flex-direction:column;font-size:11px;text-transform:uppercase;letter-spacing:.05em;color:#8a8068;gap:3px}
  .editform .full{grid-column:1 / -1}
  .editform input,.editform select,.editform textarea{font:inherit;font-size:13px;padding:6px 8px;border:1px solid #d8cfb8;border-radius:3px;color:#2c2a24;background:#fff;text-transform:none;letter-spacing:0}
  .editform button{grid-column:1 / -1;justify-self:start}
  .editform .hint{font-size:11px;text-transform:none;letter-spacing:0;color:#8a8068}
</style></head><body>
<header>
  <h1>Bush Riding — Admin</h1>
  <a class="count" href="/admin/preorders">Pre-orders →</a>
  <div class="count">${pending} pending · ${rows.length} routes · ${events.length} bush events · ${famous.length} famous events</div>
  <nav class="tabs" role="tablist">
    <button class="tab is-active" data-tab="routes" type="button">Community Routes</button>
    <button class="tab" data-tab="events" type="button">Bush Events</button>
    <button class="tab" data-tab="famous" type="button">Famous Events</button>
  </nav>
</header>
<main id="tab-routes" class="tabpanel">
  <form method="POST" action="/admin/route/starts" class="actions" style="margin:0 0 12px">
    <button type="submit">Fill in missing start points</button>
    <span class="hint">Looks up the street at each route's start, for routes that don't have one yet. Up to 25 a press, about a second each.</span>
  </form>
  ${notice ? `<p class="by" style="margin:-4px 0 12px"><strong>${esc(notice)}</strong></p>` : ""}
  <details class="card published">
    <summary><span class="cname">+ New community route</span><span class="csub">add a route directly — skips the public submit form</span></summary>
    <div class="body">
    <div class="meta">
      <details class="edit" open><summary>Create route</summary>${routeCreateForm()}</details>
    </div>
    </div>
  </details>
  ${rows.length ? rows.map(card).join("") : "<p>No submissions yet.</p>"}
</main>
<main id="tab-famous" class="tabpanel" hidden>
  <details class="card">
    <summary><span class="cname">+ New famous event</span><span class="csub">a well-known, usually annual event with several routes</span></summary>
    <div class="body">
    <div class="meta">
      <details class="edit" open><summary>Create famous event</summary>${famousForm({})}</details>
    </div>
    </div>
  </details>
  ${famous.length ? famous.map(famousCard).join("") : "<p>No famous events yet — create one above, then tag routes to it from Community Routes.</p>"}
</main>
<main id="tab-events" class="tabpanel" hidden>
  <details class="card upcoming">
    <summary><span class="cname">+ New event</span><span class="csub">create a community bush ride</span></summary>
    <div class="body">
    <div class="meta">
      <details class="edit" open>
        <summary>Create event</summary>
        ${eventForm({ status: "upcoming", interested_count: 0 })}
      </details>
    </div>
    </div>
  </details>
  ${events.length ? events.map(eventCard).join("") : "<p>No events yet — create one above.</p>"}
</main>
<div class="save-error" id="save-error" role="alertdialog" aria-labelledby="save-error-title" aria-describedby="save-error-msg" hidden>
  <h2 id="save-error-title">Couldn't save that</h2>
  <p id="save-error-msg"></p>
  <p class="keep">Everything you entered is still in the form. Fix the problem and save again.</p>
  <button type="button" id="save-error-ok">OK</button>
</div>
<script>
  /* Every admin form is sent in the background, so an error never throws
     away what was typed (or the GPX and photo you picked: a browser can't
     put a chosen file back into a form after the page reloads). Success
     moves on exactly as a normal post would; an error opens the box above
     and leaves the form alone. */
  (function () {
    var box = document.getElementById("save-error");
    var msg = document.getElementById("save-error-msg");
    var ok = document.getElementById("save-error-ok");
    var lastForm = null;
    function showError(text) {
      msg.textContent = text;
      box.hidden = false;
      ok.focus();
    }
    function hideError() {
      box.hidden = true;
      if (lastForm) {
        var first = lastForm.querySelector("input:not([type=hidden]),select,textarea");
        if (first) first.scrollIntoView({ block: "center" });
      }
    }
    ok.addEventListener("click", hideError);
    document.addEventListener("keydown", function (e) { if (e.key === "Escape" && !box.hidden) hideError(); });
    function go(to) {
      var u = new URL(to || "/admin", location.href);
      // Same page with only the #tab changed wouldn't reload by itself.
      if (u.pathname + u.search === location.pathname + location.search) {
        history.replaceState(null, "", u.hash || location.hash);
        location.reload();
      } else {
        location.assign(u.href);
      }
    }
    document.addEventListener("submit", function (e) {
      var form = e.target;
      // A cancelled confirm() ("Delete permanently?") has already stopped it.
      // Attributes, not form.action / form.method: a button named "action"
      // (Approve / Reject / Delete) shadows those properties.
      var method = (form.getAttribute && form.getAttribute("method")) || "";
      var target = form.getAttribute && form.getAttribute("action");
      if (e.defaultPrevented || method.toLowerCase() !== "post" || !target || !window.fetch || !window.FormData) return;
      e.preventDefault();
      if (form.dataset.busy) return;
      var btn = e.submitter || form.querySelector("button:not([type=button])");
      var data;
      try { data = new FormData(form, e.submitter || undefined); } catch (_) {
        data = new FormData(form);
        if (e.submitter && e.submitter.name) data.append(e.submitter.name, e.submitter.value);
      }
      form.dataset.busy = "1";
      lastForm = form;
      var label = btn ? btn.textContent : "";
      if (btn) { btn.setAttribute("aria-busy", "true"); btn.disabled = true; if ((form.getAttribute("enctype") || "") === "multipart/form-data") btn.textContent = "Saving…"; }
      function done() {
        delete form.dataset.busy;
        if (btn) { btn.removeAttribute("aria-busy"); btn.disabled = false; btn.textContent = label; }
      }
      fetch(new URL(target, location.href).href, { method: "POST", body: data, credentials: "same-origin", headers: { "X-Admin-Fetch": "1" } })
        .then(function (res) {
          var type = res.headers.get("content-type") || "";
          var body = type.indexOf("json") >= 0 ? res.json().catch(function () { return {}; }) : res.text().then(function (t) { return { text: t }; });
          return body.then(function (b) {
            if (res.ok && b && b.ok) return go(b.redirect);
            done();
            if (res.status === 401) return showError("You've been signed out of moderation. Copy anything you need from the form, then reload the page to sign in again.");
            var reason = (b && b.error) || (b && b.text && b.text.trim().slice(0, 400)) || "";
            showError(reason || "The server said no (error " + res.status + ") without giving a reason.");
          });
        })
        .catch(function () {
          done();
          showError("Couldn't reach the server. Check your connection and save again.");
        });
    });
  })();
  (function () {
    var tabs = document.querySelectorAll(".tab");
    var panels = ["routes", "events", "famous"];
    function show(name) {
      if (panels.indexOf(name) < 0) name = "routes";
      tabs.forEach(function (t) { t.classList.toggle("is-active", t.dataset.tab === name); });
      panels.forEach(function (n) {
        var el = document.getElementById("tab-" + n);
        if (el) el.hidden = n !== name;
      });
      history.replaceState(null, "", "#" + name);
    }
    tabs.forEach(function (t) {
      t.addEventListener("click", function () { show(t.dataset.tab); });
    });
    show((location.hash || "").replace("#", "") || "routes");
  })();
</script>
</body></html>`;
}
