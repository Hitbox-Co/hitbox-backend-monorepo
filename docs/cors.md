# CORS — browser origin allow-list

The API accepts **browser** requests only from an allow-list of origins. Code: [apps/backend/src/cors.ts](../apps/backend/src/cors.ts), wired in [apps/backend/src/app.ts](../apps/backend/src/app.ts). Tests: [apps/backend/tests/cors.test.ts](../apps/backend/tests/cors.test.ts).

| Request | What happens |
|---|---|
| `Origin` on the list | `Access-Control-Allow-Origin: <that origin>` + `Vary: Origin`; preflight answered `204` with the allowed methods and the requested headers (`Authorization`, `Content-Type`, `Idempotency-Key`, …) |
| `Origin` not on the list | No `Access-Control-Allow-*` headers, so the browser won't let the page read the response. A preflight (`OPTIONS` + `Access-Control-Request-Method`) is refused with `403` |
| No `Origin` header | Untouched. Server-to-server calls (the Stripe webhook at `/webhooks/payments/stripe`), curl, and the mobile app keep working |

CORS is a browser rule, not authentication: it stops other websites' pages from reading API responses in a user's browser. It does not block curl or servers, which is why every protected route still requires a Bearer token. Credentials mode is off, because auth is a Bearer token, not a cookie.

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `CORS_ALLOWED_ORIGINS` | `https://hitboxcollectibles.com,https://console.hitboxcollectibles.com` | Comma-separated exact origins: scheme + host + optional port, no path. Trailing `/` is ignored. Setting it **replaces** the defaults. `*` is rejected. |
| `CORS_ALLOW_LOCALHOST` | unset | The literal `true` also allows `http://localhost:<any port>`, `http://127.0.0.1:<port>` and `http://[::1]:<port>`. The backend refuses to start with it when `NODE_ENV=production`. |

An invalid entry stops the backend at boot with a message naming the entry.

`app.hitboxcollectibles.com` is not on the default list. It is the React Native Android app, which sends no `Origin` header, so CORS never applies to it. If a web page is ever served from that host and calls the API from a browser, add `https://app.hitboxcollectibles.com` to `CORS_ALLOWED_ORIGINS`.

Typical local setups (in the root `.env` / `.env.local`):

```dotenv
# Frontend on localhost:3000 talking to the local API
CORS_ALLOW_LOCALHOST=true

# Or list localhost explicitly instead of allowing every port
# CORS_ALLOWED_ORIGINS=https://console.hitboxcollectibles.com,http://localhost:3000
```

Leave `CORS_ALLOW_LOCALHOST` unset (and keep localhost out of `CORS_ALLOWED_ORIGINS`) to check the restriction: then only the listed origins work.

## Testing the allow-list locally

### With curl (quickest)

curl sends whatever `Origin` you give it. Start the backend (`pnpm --filter backend dev`) with localhost off, then:

```powershell
# Allowed: the response carries Access-Control-Allow-Origin: https://console.hitboxcollectibles.com
curl.exe -i -H "Origin: https://console.hitboxcollectibles.com" http://localhost:8080/api/v1/health

# Disallowed: no Access-Control-Allow-Origin header in the response
curl.exe -i -H "Origin: https://evil.example.com" http://localhost:8080/api/v1/health

# Preflight, allowed: 204 with Access-Control-Allow-Methods / -Headers
curl.exe -i -X OPTIONS -H "Origin: https://console.hitboxcollectibles.com" -H "Access-Control-Request-Method: POST" -H "Access-Control-Request-Headers: authorization,idempotency-key" http://localhost:8080/api/v1/health

# Preflight, disallowed: 403
curl.exe -i -X OPTIONS -H "Origin: https://evil.example.com" -H "Access-Control-Request-Method: POST" http://localhost:8080/api/v1/health

# app.hitboxcollectibles.com is not on the default list: no Access-Control-Allow-Origin
curl.exe -i -H "Origin: https://app.hitboxcollectibles.com" http://localhost:8080/api/v1/health

# localhost while CORS_ALLOW_LOCALHOST is unset: no Access-Control-Allow-Origin
curl.exe -i -H "Origin: http://localhost:3000" http://localhost:8080/api/v1/health
```

(`curl.exe`, because `curl` in Windows PowerShell 5.1 is an alias for `Invoke-WebRequest`.)

### With a real browser (hosts file)

To see the browser enforce it, serve the frontend from a host name that looks like the console's:

1. Map the name to your machine. As administrator, add this line to `C:\Windows\System32\drivers\etc\hosts` (`/etc/hosts` on macOS/Linux):
   ```
   127.0.0.1  console.hitboxcollectibles.com
   ```
   While this line is there, that browser reaches **your machine**, not the real console. Remove it when you are done.
2. Run the frontend dev server and open it at `http://console.hitboxcollectibles.com:<port>`. The browser then sends `Origin: http://console.hitboxcollectibles.com:<port>`: **http** and with a port, so it is not the same origin as the production `https://console.hitboxcollectibles.com`. Allow exactly that origin:
   ```dotenv
   CORS_ALLOWED_ORIGINS=http://console.hitboxcollectibles.com:3000
   # CORS_ALLOW_LOCALHOST unset
   ```
3. Restart the backend. API calls from `http://console.hitboxcollectibles.com:3000` succeed.
4. Open the same frontend at `http://localhost:3000`. Its API calls now fail with a CORS error in the browser console. Set `CORS_ALLOW_LOCALHOST=true`, restart, and they work again.

### Automated tests

```powershell
cd apps/backend; npx tsx --test tests/cors.test.ts
```

They cover an allowed origin, a disallowed origin, preflights both ways, a request with no `Origin` (the webhook route), localhost on and off, and the env parsing.
