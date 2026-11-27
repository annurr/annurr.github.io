// supabase/functions/github-release-proxy/index.ts
//
// Hardened replacement for the open proxy that currently answers anonymous
// requests at /functions/v1/github-release-proxy.
//
// BEFORE (vulnerable): no auth required, JWT verification disabled, any URL
// fetched, `Access-Control-Allow-Origin: *`.
// AFTER: JWT verified by the gateway, host + path allowlist, redirects walked
// hop-by-hop and re-validated, size cap enforced while streaming, CORS pinned
// to the site origin, non-binary content refused.
//
// Deploy (do NOT pass --no-verify-jwt):
//   supabase functions deploy github-release-proxy
//
// Then confirm it is closed:
//   curl -i "https://<ref>.supabase.co/functions/v1/github-release-proxy?url=https://example.com/"
//   # expect 401

const ALLOWED_HOSTS = new Set([
  "github.com",
  "raw.githubusercontent.com",
]);

// Hosts GitHub redirects release assets to. Only reachable *after* a request
// that already passed the stricter first-hop check above.
const REDIRECT_HOSTS = new Set([
  "github.com",
  "raw.githubusercontent.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
]);

// Only your own repository may be proxied.
const ALLOWED_PATH_PREFIXES = [
  "/annurr/annurr.github.io/releases/",
  "/annurr/annurr.github.io/raw/",
  "/annurr/annurr.github.io/main/",
  "/annurr/annurr.github.io/master/",
  "/annurr/annurr.github.io/archive/",
];

// Binaries only. Refusing text/html kills the "serve phishing from a
// supabase.co subdomain" and "reflect arbitrary content" cases.
const ALLOWED_TYPES = new Set([
  "application/octet-stream",
  "binary/octet-stream",
  "application/x-iso9660-image",
  "application/zip",
  "application/json",
]);

const MAX_BYTES = 600 * 1024 * 1024;
const TIMEOUT_MS = 15 * 60 * 1000;
const MAX_REDIRECTS = 5;
const SITE_ORIGIN = "https://annurr.github.io";

const cors: Record<string, string> = {
  "Access-Control-Allow-Origin": SITE_ORIGIN,
  "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, range",
  "Access-Control-Max-Age": "86400",
  "Vary": "Origin",
};

function fail(status: number, message: string): Response {
  return new Response(JSON.stringify({ error: message }), {
    status,
    headers: { ...cors, "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

function checkFirstHop(raw: string): URL {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error("invalid url");
  }
  if (u.protocol !== "https:") throw new Error("only https is allowed");
  if (u.username || u.password) throw new Error("credentials in url are not allowed");
  if (u.port && u.port !== "443") throw new Error("non-standard port");
  if (!ALLOWED_HOSTS.has(u.hostname.toLowerCase())) throw new Error("host not allowed");

  const pathAndQuery = u.pathname + u.search;
  if (!ALLOWED_PATH_PREFIXES.some((p) => pathAndQuery.startsWith(p))) {
    throw new Error("path not allowed");
  }
  return u;
}

function checkRedirect(raw: string): URL {
  const u = new URL(raw);
  if (u.protocol !== "https:") throw new Error("redirect to non-https");
  if (!REDIRECT_HOSTS.has(u.hostname.toLowerCase())) throw new Error("redirect host not allowed");
  return u;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  if (req.method !== "GET" && req.method !== "HEAD") return fail(405, "method not allowed");

  const requested = new URL(req.url).searchParams.get("url");
  if (!requested) return fail(400, "Missing 'url'");

  let target: URL;
  try {
    target = checkFirstHop(requested);
  } catch (e) {
    return fail(400, (e as Error).message);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);

  try {
    let res: Response | null = null;

    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      res = await fetch(target, {
        method: req.method === "HEAD" ? "HEAD" : "GET",
        redirect: "manual",
        signal: controller.signal,
        headers: { "User-Agent": "annurr-portfolio-proxy/2.0" },
      });

      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get("location");
        if (!loc) return fail(502, "upstream redirect without location");
        try {
          target = checkRedirect(new URL(loc, target).toString());
        } catch (e) {
          return fail(502, (e as Error).message);
        }
        continue;
      }
      break;
    }

    if (!res) return fail(502, "no upstream response");
    if (res.status >= 300 && res.status < 400) return fail(502, "too many redirects");
    if (!res.ok) return fail(502, `upstream returned ${res.status}`);

    const type = (res.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
    if (type && !ALLOWED_TYPES.has(type)) {
      return fail(415, `content-type not allowed: ${type}`);
    }

    const declared = Number(res.headers.get("content-length") ?? "0");
    if (declared > MAX_BYTES) return fail(413, "file too large");

    if (req.method === "HEAD") {
      return new Response(null, {
        status: 200,
        headers: {
          ...cors,
          "Content-Type": type || "application/octet-stream",
          "Content-Length": res.headers.get("content-length") ?? "",
        },
      });
    }

    // Stream with a hard byte ceiling so a lying Content-Length cannot blow past it.
    let sent = 0;
    const bounded = res.body!.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, ctrl) {
          sent += chunk.byteLength;
          if (sent > MAX_BYTES) {
            controller.abort();
            ctrl.error(new Error("response exceeded size limit"));
            return;
          }
          ctrl.enqueue(chunk);
        },
      }),
    );

    return new Response(bounded, {
      status: 200,
      headers: {
        ...cors,
        "Content-Type": type || "application/octet-stream",
        "Cache-Control": "public, max-age=86400",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'",
      },
    });
  } catch (e) {
    if ((e as Error).name === "AbortError") return fail(504, "upstream timed out");
    return fail(502, "fetch failed");
  } finally {
    clearTimeout(timer);
  }
});
