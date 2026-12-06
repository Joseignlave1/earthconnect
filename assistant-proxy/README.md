# Assistant proxy

A Cloudflare Worker between the workspace chat and the OpenAI Responses API. It keeps the
provider's API key off the frontend (RNF-14, task T-09): the key lives only in the Worker, as a secret.

```
browser chat ──POST /v1/responses──► this Worker ──► https://api.openai.com/v1/responses
             ◄────── streamed answer (SSE), passed through unchanged ──────
```

The site is static on Cloudflare Pages and anything shipped to the browser is public, so the chat cannot hold
the key itself. The Worker adds the key to each request, forwards it to OpenAI and streams the answer back.

## How it is built

| File                                                                   | Role                                                                                                                                                                               |
| ---------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`src/index.ts`](src/index.ts)                                         | Worker entry point. It holds only the default export, because Workers treat every named export of the main module as an entrypoint.                                                |
| [`src/proxy.ts`](src/proxy.ts)                                         | Request handling. It checks the origin, applies the rate limit, reads the body up to a size limit, forwards the request and relays the answer. It also builds the JSON errors.     |
| [`src/openai.ts`](src/openai.ts)                                       | Everything specific to OpenAI: which request fields are accepted, what the proxy fixes itself, and the upstream call. A different provider would get its own module like this one. |
| [`src/cors.ts`](src/cors.ts)                                           | Allowed origins, including the `https://*.domain` pattern, and the CORS headers.                                                                                                   |
| [`wrangler.toml`](wrangler.toml)                                       | Worker name, non-secret settings and the rate limit binding.                                                                                                                       |
| [`../tests/assistant-proxy.test.ts`](../tests/assistant-proxy.test.ts) | Tests with a fake OpenAI. They need neither network access nor Wrangler.                                                                                                           |

Decisions behind it:

- **A separate Worker** rather than a Pages Function. It deploys independently from the site, keeps its own secret
  and rate limit, and runs locally with `wrangler dev`.
- **An allow-list, not a pass-through.** An open proxy would let anyone use the team's key for anything. The proxy
  restricts `model` to `ALLOWED_MODELS` (defaulting to `OPENAI_MODEL`), fixes the output cap, defaults reasoning effort
  to `high` (allowing `low` / `medium` / `high` / `xhigh` / `max`), requires `service_tier` (`default` / `fast`), and
  accepts only what the chat needs: function tools and text content. Unknown fields are refused with a 400 rather than
  dropped, so that a client mistake shows up at once.
- **Streaming is passed through unchanged.** The Worker never buffers or parses OpenAI's events, and the chat parses
  them itself (T-06).
- **Nothing stored by default.** `store` defaults to `false`, so OpenAI does not keep the conversations. The chat may
  still ask for `store: true` if it adopts `previous_response_id`.
- **No credentials in CORS.** The site sends COOP `same-origin` and COEP `credentialless`, so the chat calls with
  `credentials: 'omit'`. The proxy never asks for cookies and drops OpenAI's.
- **A rejected key is hidden.** OpenAI's message for an invalid key quotes part of it, so the proxy replaces that
  answer with `upstream_auth_failed`.

The root `tsconfig.json` references [`tsconfig.json`](tsconfig.json), so `npx tsc -b` also checks the Worker.

## Behaviour

- **One route:** `POST /v1/responses`, with a JSON body in the Responses API format. It also answers `OPTIONS`
  preflights. Any other route gets 404.
- **Accepted fields:** `input` (required), `service_tier` (required: `default` or `fast`), `model` (optional, must be
  in `ALLOWED_MODELS` or `OPENAI_MODEL`), `reasoning` (optional `{ effort }` in `low`, `medium`, `high`, `xhigh`, `max`;
  defaults to `REASONING_EFFORT`), `instructions`, `tools`, `tool_choice`, `parallel_tool_calls`,
  `previous_response_id`, `stream`, `store`, and `include`. Everything else is refused. More precisely:
  - Tools must be `type: "function"`. Hosted tools such as web search, file search or MCP are refused.
  - Input content must be text. Images, files and audio are refused.
  - `include` may only be `reasoning.encrypted_content`.
- **CORS:** only for the origins in `ALLOWED_ORIGINS`. The answer keeps only `content-type` and `x-request-id` from
  OpenAI's headers.
- **Rate limit:** the `RATE_LIMITER` binding limits requests per client IP and per Cloudflare location
  (approximate). One chat message can take several calls, one per tool round. Cloudflare advises against keying on
  IP addresses, because users can share one, but the site has no signed-in users to key on instead.
- **Errors** are JSON: `{ "error": { "code", "message" } }`, with CORS headers so the chat can read them.

| Status    | Code                                            | When                                               |
| --------- | ----------------------------------------------- | -------------------------------------------------- |
| 400       | `invalid_request` / `invalid_json`              | Refused field, tool or content; body is not JSON   |
| 403       | `origin_not_allowed`                            | Missing `Origin`, or an origin that is not allowed |
| 404 / 405 | `not_found` / `method_not_allowed`              | Other route; method other than POST/OPTIONS        |
| 413 / 415 | `payload_too_large` / `unsupported_media_type`  | Body over `MAX_BODY_BYTES`; not JSON               |
| 429       | `rate_limited`                                  | Rate limit exceeded (`Retry-After: 60`)            |
| 500       | `proxy_misconfigured`                           | No API key or model configured                     |
| 502       | `upstream_auth_failed` / `upstream_unreachable` | OpenAI rejected the key; OpenAI unreachable        |

Other OpenAI errors pass through with their status and body, such as an invalid tool schema, an unknown model,
or OpenAI's own rate limit and quota.

## Configuration

Non-secret settings are in [`wrangler.toml`](wrangler.toml) under `[vars]`. Restart `proxy:dev`, or redeploy,
after changing them.

| Variable            | Meaning                                                                                   |
| ------------------- | ----------------------------------------------------------------------------------------- |
| `OPENAI_MODEL`      | Default model when the request omits `model`. Check OpenAI's model list before deploying. |
| `ALLOWED_MODELS`    | Comma-separated model allowlist accepted from the chat (`OPENAI_MODEL` is always allowed) |
| `REASONING_EFFORT`  | Default reasoning effort when omitted; leave empty for models without reasoning           |
| `MAX_OUTPUT_TOKENS` | `max_output_tokens` for every request                                                     |
| `MAX_BODY_BYTES`    | Largest accepted request body                                                             |
| `ALLOWED_ORIGINS`   | Comma-separated origins; `https://*.example.dev` allows one subdomain level               |

The rate limit is set by `[[ratelimits]]` in the same file (`limit` per `period`; the period is 10 or 60 seconds).
`compatibility_date` is the newest that Wrangler 4.129.0 runs locally. Upgrade both together.

The secret `OPENAI_API_KEY` is never in the repository.

## Getting an OpenAI API key

1. Sign in at <https://platform.openai.com>. The API is billed separately from a ChatGPT subscription: the
   organization needs credit under **Settings → Billing**, or OpenAI answers `insufficient_quota`.
2. Under **Settings → Limits**, set a monthly spending limit on the project. Tests cost cents.
3. Under **API keys → Create new secret key**, create a key (`sk-…`). Copy it; it is shown only once.

**In a team,** give each developer their own key in the team's OpenAI project. Everyone then shares one spending
limit, the dashboard shows each key's usage, and a leaked key can be revoked alone. If you share a development
key instead, use a password manager, never chat, email or the repository.

## Running it locally

`.dev.vars` lives only on your machine: it is git-ignored, so each developer creates their own.

```bash
cp assistant-proxy/.dev.vars.example assistant-proxy/.dev.vars   # then put your key in .dev.vars
npm run proxy:dev                                                  # http://localhost:8787
```

`.dev.vars` holds one line: `OPENAI_API_KEY=sk-…`. It must have no quotes or spaces. The proxy is ready when
Wrangler prints `Ready on http://localhost:8787`. Stop it with Ctrl+C. The first run downloads Wrangler through
`npx`.

### Testing it

Run these from a terminal. The browser console accepts only JavaScript.

**A streamed answer.** This checks the key and the model. `-N` prints events as they arrive:

```bash
curl -N http://localhost:8787/v1/responses \
  -H 'Origin: http://localhost:5173' -H 'content-type: application/json' \
  -d '{"input":"Say hello in five words.","stream":true}'
```

The answer arrives in parts as `response.output_text.delta` events and ends with `response.completed`, which
also reports token usage. Without `"stream":true`, the whole answer arrives as one JSON object.

**Requests it must refuse:**

```bash
# Another origin → 403 origin_not_allowed
curl -s -w '\n' http://localhost:8787/v1/responses -H 'Origin: https://evil.example' \
  -H 'content-type: application/json' -d '{"input":"hi"}'

# Choosing the model → 400 invalid_request
curl -s -w '\n' http://localhost:8787/v1/responses -H 'Origin: http://localhost:5173' \
  -H 'content-type: application/json' -d '{"input":"hi","model":"gpt-expensive"}'
```

**From the browser,** to check CORS under the site's COOP/COEP headers as the chat will meet them. Run
`npm run dev`, open `http://localhost:5173/find`, and paste this into the DevTools console:

```js
const r = await fetch('http://localhost:8787/v1/responses', {
  method: 'POST',
  credentials: 'omit',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ input: 'Say hello in five words.', stream: true }),
})
console.log(r.status)
for await (const chunk of r.body.pipeThrough(new TextDecoderStream())) console.log(chunk)
```

It prints `200`, then the events. A CORS problem appears as a red error instead.

**Unit tests:** `npm run test:proxy`.

### Troubleshooting

| You see                                                  | Meaning                            | Fix                                                           |
| -------------------------------------------------------- | ---------------------------------- | ------------------------------------------------------------- |
| `upstream_auth_failed` (502)                             | OpenAI rejected the key            | Check `.dev.vars` and restart `proxy:dev`                     |
| `insufficient_quota` (429, from OpenAI)                  | The organization has no credit     | Add credit under Billing                                      |
| A `model` error (400 or 404, from OpenAI)                | Unknown model, or no access to it  | Change `OPENAI_MODEL` and restart                             |
| `rate_limited` (429)                                     | More than 120 requests in a minute | Wait a minute                                                 |
| `origin_not_allowed` (403) on a request that should work | No `Origin` header                 | Add `-H 'Origin: http://localhost:5173'`                      |
| `proxy_misconfigured` (500)                              | No key loaded                      | Create `.dev.vars` next to `wrangler.toml` and restart        |
| `Address already in use`                                 | Port 8787 is taken                 | Stop the other session, or `npm run proxy:dev -- --port 8788` |

## Deploying to Cloudflare

The code does not change between local and deployed use. Only two things do: where the key comes from, and
which URL the site calls. Deploying needs access to the project's Cloudflare account, the one that already hosts
`earth-connect` and `earth-connect-assets`.

### Before the first deploy

- **Model.** Confirm `OPENAI_MODEL` against OpenAI's current model list.
- **Allowed origins.** `ALLOWED_ORIGINS` includes `http://localhost:5173`, so the deployed proxy also serves anyone
  running the site locally. That is handy for developing without a key, but costs are then capped only by the
  spending limit. Remove the localhost entries for a stricter deployment.
- **Branch previews.** Pages serves previews at `https://<branch>.earth-connect.pages.dev`. Add
  `https://*.earth-connect.pages.dev` to `ALLOWED_ORIGINS` if previews should be able to use the chat.
- **Deployed key.** Use a separate key for the deployed Worker, in a project with a spending limit.

### Steps

```bash
cd assistant-proxy
npx wrangler@4.129.0 login                       # the project's Cloudflare account
npx wrangler@4.129.0 secret put OPENAI_API_KEY   # prompts for the key and stores it encrypted
npx wrangler@4.129.0 deploy                      # prints the public URL, e.g. https://earth-connect-assistant.<account>.workers.dev
```

Then point the site at the Worker:

1. Add a committed `.env.pages` file at the repository root. It is read by `npm run build:pages`, which runs Vite
   in `pages` mode. The URL is not secret.

   ```
   VITE_ASSISTANT_PROXY_URL=https://earth-connect-assistant.<account>.workers.dev
   ```

   The chat reads this variable once the model loop (T-06) is in place. Until then it has no effect.
2. Build and deploy the site as usual: `npm run build:pages`, then `wrangler pages deploy` (see the root README).
   Deploy the Worker first, so its URL is known.

### Checking the deployment

```bash
curl -N https://earth-connect-assistant.<account>.workers.dev/v1/responses \
  -H 'Origin: https://earth-connect.pages.dev' -H 'content-type: application/json' \
  -d '{"input":"Say hello in five words.","stream":true}'
grep -r "sk-" dist-pages   # must print nothing: no key in the site's build
```

### Maintenance

| Task                                    | Command (from `assistant-proxy/`)                                                   |
| --------------------------------------- | ----------------------------------------------------------------------------------- |
| Publish code or `wrangler.toml` changes | `npx wrangler@4.129.0 deploy`                                                       |
| Replace the key                         | `npx wrangler@4.129.0 secret put OPENAI_API_KEY`, then revoke the old key in OpenAI |
| Watch live requests and errors          | `npx wrangler@4.129.0 tail`                                                         |
| Go back to the previous version         | `npx wrangler@4.129.0 rollback`                                                     |
