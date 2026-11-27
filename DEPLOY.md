# Deployment runbook — security fixes

Everything in this branch is ready to push. Two of the fixes land with a `git push`;
the third needs Supabase. **The Critical issue is fixed by code alone**, so pushing
closes it even if you do nothing else.

---

## What changed

| # | Issue | Fixed by | Needs |
|---|-------|----------|-------|
| C1 | Anonymous INSERT → unescaped `innerHTML` in admin = session theft | `admin.html` now encodes every log field; `js/escape.js` added | `git push` |
| H1 | Open proxy / SSRF in `github-release-proxy` | new function source + client only proxies real release URLs | Supabase deploy |
| M1 | Attribute-context XSS (`post.image`, `post.title`) | `index.html`, `blog.html` use `escAttr()`/`safeUrl()` | `git push` |
| M2 | DOMPurify 3.0.8 with known bypasses | vendored **3.5.0** at `js/vendor/purify.min.js` | `git push` |
| M3 | Sanitizer failed open when CDN missing | `js/script.js` fails closed; `tools.html` now loads DOMPurify | `git push` |
| M4 | CSP `unsafe-eval` + `unpkg`/`cdnjs` script origins + `img-src https:` | tightened on all 4 pages; calculator no longer uses `Function()` | `git push` |
| M5 | Floating `@2` CDN dependency, no SRI | supabase-js **2.119.2** vendored locally | `git push` |
| L1 | Broken exports, missing `.gitignore`, workflow permissions | removed 4 undefined globals; `.gitignore` restored; `permissions: {}` | `git push` |
| L2 | SEO/privacy | meta description, OG tags, canonical, `security.txt`, `404.html`, sitemap fixed | `git push` |
| P1 | 2.3 MB first load | WebP derivatives + `srcset`: 1.8 MB → ~118 KB for the two photos | `git push` |

---

## Step 1 — Ship the code

```bash
git add -A
git commit -m "security: close anon-log XSS chain, harden CSP, vendor deps, compress images"
git push origin main
```

GitHub Pages redeploys in ~1 minute.

> This single step closes **C1**. The admin dashboard can no longer execute
> anything that arrives from `github_action_logs`, regardless of what is in it.

---

## Step 2 — Lock the write policy (Supabase)

Run `supabase/migrations/20261127000000_security_hardening.sql`:

```bash
supabase link --project-ref svhwsfzvaotanzbcwcez
supabase db push
```

or paste the file into **Supabase → SQL Editor → Run**.

It is idempotent. It will:

- drop every INSERT/ALL policy on `github_action_logs` (whatever they are named),
- revoke anon/authenticated INSERT/UPDATE/DELETE on that table,
- create `public.log_keepalive(status, message)` — a SECURITY DEFINER RPC that
  only accepts `success`/`failed`, truncates to 500 chars, and throttles to one
  row per 30 s, so the table cannot be flooded,
- stop anon writing to `audit_logs`,
- delete the two orphan `homepage_config` rows.

The updated `.github/workflows/keep_alive.yml` already calls that RPC.

> **Order matters.** Push the workflow change (Step 1) before running the
> migration, otherwise the old workflow's direct INSERT starts failing — it
> reports success anyway, but the log rows stop.

---

## Step 3 — Redeploy the proxy

```bash
supabase functions deploy github-release-proxy
```

Do **not** pass `--no-verify-jwt`. The new function also enforces:

- host + path allowlist (`annurr/annurr.github.io` only),
- redirects walked hop-by-hop, each hop re-validated against GitHub's asset hosts,
- `application/octet-stream` style responses only (no `text/html` reflection),
- 600 MB hard cap enforced *while streaming*,
- `Access-Control-Allow-Origin: https://annurr.github.io`.

The client (`js/tools.js`) now authenticates the call with the anon key, so
downloads keep working with JWT verification on.

---

## Step 4 — Verify

```bash
# 1. anonymous write must now be denied
curl -i -X POST "https://svhwsfzvaotanzbcwcez.supabase.co/rest/v1/github_action_logs" \
  -H "apikey: $ANON" -H "Authorization: Bearer $ANON" \
  -H "Content-Type: application/json" -d '{"status":"failed","error_message":"x"}'
# expect 401/403 (previously 201)

# 2. proxy must require auth
curl -i "https://svhwsfzvaotanzbcwcez.supabase.co/functions/v1/github-release-proxy?url=https://example.com/"
# expect 401 (previously 200 with example.com's HTML)

# 3. the site still works
curl -s https://annurr.github.io/ | grep -c "js/vendor/purify.min.js"   # 1
```

Then open the site, log into `/admin.html`, and confirm:
Overview, Homepage, Posts, Audit Log, System Monitor all render, and the blog
modal still opens a post.

---

## Step 5 — Recommended follow-ups (not code)

1. **MFA on the admin account** — Supabase → Authentication → Providers → enable TOTP.
   That account can rewrite every page.
2. **Pin RLS to your uid** — section 4 of the migration has a ready template.
   Today "admin" means "any authenticated user".
3. **Move the ISOs out of git.** 210 MB (164 MB clones). Put them on a GitHub
   Release and point `vm_config` at it; the proxy already supports that path.
4. **Put Cloudflare in front.** GitHub Pages cannot send headers. `_headers` is
   ready for Cloudflare Pages / Netlify and adds `frame-ancestors`, `nosniff`,
   `Referrer-Policy`, `Permissions-Policy`.
5. **Rotate anything pasted into a chat** — if you share a Supabase
   `service_role` key or a GitHub token with me or anyone else, treat it as
   burned and rotate it afterwards.
6. **Blog post URLs.** Posts open in a modal with no route, so nothing is
   indexable or shareable. Prerender to `/blog/<slug>.html` at build time.

---

## Notes and trade-offs

- **`tools.html` keeps `'unsafe-eval'`.** The v86 emulator compiles WebAssembly,
  which needs it in current Chromium. `_headers` upgrades this to the narrower
  `'wasm-unsafe-eval'` when you move off Pages.
- **`img-src` no longer allows `https:` wholesale.** The exfiltration channel is
  closed. Consequence: a blog post image must be local or on your Supabase
  Storage host — arbitrary external image URLs will now be blocked by CSP.
- **`'unsafe-inline'` remains** on all pages because the pages use inline
  `<script>` blocks and inline `onerror=` handlers. Removing it is a refactor
  (extract inline scripts, replace handlers with `addEventListener`), worth doing
  if you want a genuinely strict CSP.
- **Leftover test rows** from my audit: two rows in `github_action_logs` with
  `error_message LIKE 'dsh-audit%'`. Delete with:
  ```sql
  delete from public.github_action_logs where error_message like 'dsh-audit%';
  ```
- **Rollback:** `git revert` this commit. The migration is not automatically
  reversible — to undo it, recreate an INSERT policy on `github_action_logs` for
  the `anon` role.
