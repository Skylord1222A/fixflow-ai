# FixFlow AI

Text-to-job workbench for service shops (mechanics, electricians, plumbers). Shop owners run jobs over iMessage, RCS, or SMS with no app and no login. FixFlow AI replies in the same thread, typically in seconds, and never invents a confirmation or a payment.

Built for the Linq **Merry Shipmas** track. Deterministic brain, zero runtime dependencies, in-memory state, and a Render Free web service Blueprint for public deployment.

## Run locally

Requires Node.js 22.9+ (uses built-in `fetch`, `node:test`, `node --env-file-if-exists`).

```bash
cd fixflow-ai
npm test      # offline tests, no install needed
npm start     # http://localhost:3000 (reads .env if present)
npm run dev   # same, with --watch
```

No `npm install` is required: `package.json` has no dependencies. Without a `.env`, the app starts with the SMS CTA clearly marked **SANDBOX NUMBER PENDING** and the webhook disabled (503) until secrets are configured.

Copy `.env.example` to `.env` and fill in your own values when you have a Linq sandbox account.

## What works without any Linq credentials

- `GET /` - public companion page, zero login wall, SMS START button above the fold (placeholder until `LINQ_SMS_NUMBER` is set).
- `GET /api/health` - 200 JSON with integration flags only (no secrets, no phone numbers).
- `GET /api/turns` - last 5 turns with phone numbers and emails redacted.
- `POST /api/brain` - web tester that runs the exact same deterministic brain as SMS.
- `npm test` - offline test suite with a fake Linq transport and signed webhook fixtures.

## Commands

Commands are case-insensitive. Whitespace is collapsed. Tickets are `FF-001`, `FF-002`, ... numbered **per sender**; every new sender starts at `FF-001`. Statuses move strictly `NEW -> QUOTED -> DONE -> PAID`.

| You text | Result |
| --- | --- |
| `START` | Welcome + example (`JOB: Jane Doe, brake pads grinding, high`) + command list |
| `JOB: <customer>, <issue>, <urgency>` | Creates next ticket as `NEW`. Urgency: `low`, `normal`, `high`, `urgent` |
| `QUOTE FF-001 <amount>` | Records quote, status `QUOTED`, returns customer-ready quote text. Allowed in `NEW` or `QUOTED` (revision); rejected after `DONE`/`PAID` |
| `STATUS FF-001` | Status, customer, issue, urgency, quote, history trail |
| `DONE FF-001` | Requires a quote first. Sets `DONE`, returns completion report; states payment is not recorded yet |
| `PAID FF-001` | Requires `DONE` first. Sets `PAID`, returns receipt text. Repeated `PAID` returns the receipt without recording a second payment |
| `LIST` | Open jobs (everything not `PAID`) for that sender only |
| anything else | Helpful error with an example; no state change |

Guard rails (tested):

- `PAID` before `DONE` is refused: "is not marked DONE yet, so no payment was recorded."
- `DONE` before `QUOTE` is refused: "No completion was recorded."
- Quote revisions are recorded in history (`Quote updated from $A to $B`).
- Sending `QUOTE` with the same amount is a no-op.
- `DONE`/`PAID` are terminal for quoting; `PAID` is terminal for `DONE`.
- `START`, `LIST`, `QUOTE`, `DONE`, `PAID`, `STATUS` never fabricate a ticket, payment, or confirmation.

## HTTP API

### `GET /api/health`

```json
{
  "status": "ok",
  "service": "fixflow-ai",
  "version": "0.1.0",
  "brain": "deterministic",
  "time": "2026-12-16T00:00:00.000Z",
  "integrations": {
    "linqWebhookSecretConfigured": false,
    "linqApiTokenConfigured": false,
    "linqSmsNumberConfigured": false,
    "linqBotNumberFilterConfigured": false
  }
}
```

### `GET /api/turns`

Returns `{ "turns": [...], "count": n, "limit": 5 }`. Only the latest 5 turns. Every string is passed through phone/email redaction at insert time and again on read (`[redacted-phone]`, `[redacted-email]`).

### `POST /api/brain`

Request: `{"sender":"demo-shop","message":"START"}` (`sender` optional, defaults to a shared `web-demo`; `message` required, max 1000 chars). `sender` is truncated/rejected above 128 chars or with control characters.

Response: `{"ok":true,"reply":"...","intent":"start"}`, plus `ticketId` when a ticket is involved. Errors are 400 JSON with `error` and `hint`.

The web tester always runs under a `web:` sender namespace (lowercased), for example `web:demo-shop`. It cannot reach any phone-number tenant or another sender's tickets. `POST /api/brain` is for the public tester; in-memory state resets on restart.

### `POST /webhook`

Standard Webhooks verification, verified against the raw request body:

- Headers: `webhook-id`, `webhook-timestamp`, `webhook-signature`
- Signed content: `{webhook-id}.{webhook-timestamp}.{raw body}`
- Secret: `whsec_<base64>` from `LINQ_WEBHOOK_SECRET`; strip prefix, base64-decode to HMAC-SHA256 key
- Signature header format: `v1,<base64>` (space-separated list supported)
- Replay guard: timestamp must be within 300 seconds of server time

Responses:

| Condition | Status | Body |
| --- | --- | --- |
| Secret not configured | 503 | `{"error":"webhook_not_configured"}` |
| Bad/missing/stale signature | 401 | `{"error":"invalid_signature"}` |
| Invalid JSON / payload | 400 | `{"error":"invalid_payload"}` |
| Non-`message.received` event | 200 | `{"received":true,"ignored":"unsupported_event"}` |
| Own/outbound message | 200 | `{"received":true,"ignored":"own_message"}` |
| Group chat | 200 | `{"received":true,"ignored":"group_chat"}` |
| Addressed to another line (allowlist set) | 200 | `{"received":true,"ignored":"other_line"}` |
| Linq token missing | 503 | `{"error":"linq_not_configured"}` |
| Processed and reply sent | 200 | `{"received":true,"duplicate":false,"intent":"..."}` |
| Duplicate `event_id` already handled | 200 | `{"received":true,"duplicate":true}` |
| Duplicate while first delivery is mid-send | 200 | `{"received":true,"duplicate":true,"processing":true}` |
| Reply send failed | 500 | `{"error":"reply_send_failed"}` |

Duplicate delivery: events are deduplicated on `event_id` (falling back to the verified `webhook-id`). State is `processing -> pending_send -> done`. A retry for an already-handled event returns 200 without re-running the brain. If the first delivery failed while sending the reply, the retry resends the stored reply text with the **same** Linq `idempotency_key` (`fixflow-<event_id>`) instead of re-running the brain.

### Linq payloads accepted

Both documented `message.received` shapes are extracted (see `src/linq.js`):

- `2026-02-03`: `data.chat.id`, `data.chat.is_group`, `data.chat.owner_handle.handle`, `data.id`, `data.direction`, `data.sender_handle.handle`, `data.sender_handle.is_me`, `data.parts`, `data.service`
- `2025-01-01` (used by `linq-team/ai-agent-example`): `data.chat_id`, `data.is_group`, `data.from`, `data.from_handle.is_me`, `data.is_from_me`, `data.message.id`, `data.message.parts`, `data.recipient_phone`, `data.recipient_handle.handle`

Only `text` parts are read, joined with newlines. Media is ignored in v1.

## Linq integration (for when you connect a sandbox)

Nothing here has been called against a live Linq account. Fields and endpoints were taken from the docs and the reference repo before writing any Linq code:

- Reference repo: `https://github.com/linq-team/ai-agent-example`
  - `src/linq/client.ts`: `POST ${LINQ_API_BASE_URL}/chats/{chatId}/messages`, `Authorization: Bearer ${LINQ_API_TOKEN}`, `Content-Type: application/json`, body `{"message":{"parts":[{"type":"text","value":"..."}],"idempotency_key":"..."}}`. Response shape `{chat_id, message:{id, ...}}`. `LINQ_API_BASE_URL` defaults to `https://api.linqapp.com/api/partner/v3`.
  - `src/webhook/handler.ts` / `src/webhook/types.ts`: legacy inbound payload fields listed above.
- Linq docs (`https://docs.linqapp.com/channel/imessage/llms.txt`): webhook Standard Webhooks headers and verification, `event_id` dedupe on at-least-once delivery, 10-second webhook response timeout, `2026-02-03` `message.received` fields, and webhook subscription creation (`POST /v3/webhook-subscriptions` with `target_url`, `subscribed_events`, optional `phone_numbers`; returns `signing_secret` once; docs recommend `?version=2026-02-03` on the target URL).

The only fields this repo sends to Linq are `message.parts` (text part only) and `message.idempotency_key`. No optimistic fields, no guessed parameters.

`src/linq.js` exposes `createLinqClient({ apiToken, baseUrl, fetchImpl, timeoutMs })`. Network failures throw a status-only error; the bearer token, request body, and phone numbers are never included in errors or logs.

## Public page

`GET /` is a single hand-built HTML page served from `public/` with a strict CSP (`default-src 'self'; script-src 'self'; style-src 'self'; ...`). No inline scripts or styles.

- With a valid E.164 `LINQ_SMS_NUMBER`: the hero CTA is `<a id="text-start" href="sms:+1...?&body=START" data-sms-state="live">` and the top badge reads `TEXT-TO-JOB LIVE`.
- Without one: the CTA has `data-sms-state="pending"`, `aria-disabled="true"`, `href="#sandbox-pending"`, the label `SMS START button pending`, and a visible note that the sandbox number is pending. It never pretends to be a live SMS link.
- The web tester uses `textContent` only, persists a random `shop-xxxx` client ID in `localStorage`, and calls `POST /api/brain`.

## Environment variables

| Variable | Purpose |
| --- | --- |
| `PORT` | Local port (default 3000). On Render, Render injects `PORT` (default 10000); do not set it yourself |
| `LINQ_SMS_NUMBER` | E.164 number used for the public `sms:` CTA and shown as the SMS line. Leave blank until you have your sandbox number |
| `LINQ_API_TOKEN` | Bearer token for sending Linq messages |
| `LINQ_WEBHOOK_SECRET` | `whsec_...` signing secret from the Linq webhook subscription |
| `LINQ_AGENT_BOT_NUMBERS` | Optional comma-separated E.164 allowlist of bot lines; leave blank to accept webhook events for any line |
| `LINQ_API_BASE_URL` | Optional override; defaults to `https://api.linqapp.com/api/partner/v3` |

Secrets are read server-side only and are never rendered into HTML, API responses, or logs. The server logs only configuration booleans.

## Deploy to Render (free web service)

`render.yaml` is a Render Blueprint for one **Free** web service. Render's Free plan does not require a payment method; if included usage runs out without one, Render suspends Free services instead of billing.

Compatibility with FixFlow as written:

- Native Node runtime, zero runtime dependencies, no build step beyond `npm install`.
- `src/index.js` binds `0.0.0.0` on `PORT` (Render injects its default `10000`; the app also falls back to `3000` locally).
- Health check path `/api/health` returns 200 JSON within Render's 5-second HTTP probe window.
- `.node-version` pins Node `24.24.0` (Render's current default, supported by `package.json` engines `>=22.9.0 <27.0.0`; `node --env-file-if-exists` requires 22.9+).
- Managed HTTPS on `*.onrender.com`, so `POST /webhook` gets a public HTTPS URL.
- Secrets are `sync: false` in `render.yaml` and entered only in the Render Dashboard.

Free-tier caveats before using this for live SMS:

- **Spin-down and cold starts.** Render spins a Free web service down after 15 minutes without inbound traffic, and the next request takes about a minute to wake it. Linq's webhook timeout is 10 seconds, so the first webhook after idle can time out and be retried; once awake, the signed retry processes normally. Warm the service by opening `/api/health` or `/` before a demo or judging session.
- **In-memory state resets.** Jobs, ticket counters, last-5 turns, and webhook dedupe state reset on spin-down, restart, or redeploy. Ticket history does not survive across separate SMS sessions after an idle period.
- **Free quotas.** 750 Free instance hours per workspace per month; exhausting included outbound bandwidth without a payment method suspends Free services for the month.
- **Not production-hardened yet.** `/api/brain` is unauthenticated and there is no rate limiting or workspace cap, so keep the URL to sandbox/demo use or add limits before real production traffic.
- **Never commit `.env`.** It is in `.gitignore`; set values in the Render Dashboard instead.

### Blueprint deploy steps (run these yourself)

1. Push this folder to a GitHub, GitLab, or Bitbucket repo. Render Blueprints deploy from Git. Confirm `.env` is not committed.
2. In the [Render Dashboard](https://dashboard.render.com), click **New > Blueprint**.
3. Click **Connect** next to the repo, set Blueprint Name `fixflow-ai`, Branch `main`, and leave Blueprint Path as `render.yaml`.
4. During creation Render prompts for each `sync: false` variable. Enter values from your own Linq sandbox (never paste them into chat or commit them):
   - `LINQ_SMS_NUMBER` - your E.164 Linq bot number.
   - `LINQ_API_TOKEN` - your Linq Partner API bearer token.
   - `LINQ_WEBHOOK_SECRET` - the `whsec_...` signing secret. If you do not have it yet, leave it blank if the form allows (or use a temporary placeholder such as `whsec_pending`) and replace it in step 7.
   - `LINQ_AGENT_BOT_NUMBERS` - optional; enter the same E.164 number as `LINQ_SMS_NUMBER` to accept events only for that line (or a comma-separated list). You can also leave it out and add it later under **Environment**.
   - Do not add `PORT`; Render injects it.
5. Review the plan (one Free web service named `fixflow-ai`, region Oregon) and click **Deploy Blueprint**.
6. When the logs show `[fixflow] listening on 0.0.0.0:...`, open the service URL shown in the dashboard (normally `https://fixflow-ai.onrender.com`, with a suffix if that name is taken): `/api/health` should return 200 JSON and `/` should load the page.
7. In Linq, create or update the webhook subscription with `target_url` `https://<your-service-host>/webhook?version=2026-02-03` and event `message.received`. Put the returned signing secret into `LINQ_WEBHOOK_SECRET` via Render Dashboard -> your service -> **Environment** -> edit/save, then let Render deploy the change.
8. From a phone, text `START` to the Linq sandbox number, then run `JOB: ...`, `QUOTE`, `DONE`, `PAID`; check `/api/turns` and the public page.

`sync: false` values are prompted for only on initial Blueprint creation; later Blueprint syncs ignore them, so rotate secrets in the service's **Environment** tab. They are not added to preview environments. To skip the Blueprint, create a service with **New > Web Service**, set Build Command `npm install --no-audit --no-fund`, Start Command `npm start`, health check path `/api/health`, and the same environment variables (still without setting `PORT`).

## Privacy and logging

- No raw phone numbers in logs: turn logs redact phone/email at insert and on read; webhook handlers log only error messages passed through redaction.
- No raw request bodies or headers are logged.
- `GET /api/turns` redacts phone numbers (international `+...` and US-style local formats) and emails.
- Webhook requests are rejected unless the Standard Webhooks signature verifies and the timestamp is within 300 seconds.
- The public web tester cannot address SMS tenants because its sender is prefixed with `web:`.

## Known v1 limitations

- **In-memory state only.** Jobs, ticket counters, turns, and webhook dedupe state reset when the process restarts. No DynamoDB/Redis/SQLite. This is intentional for v1.
- **No LLM.** The brain is fixed deterministic rules. No Anthropic/OpenAI dependency, no API keys needed for the brain.
- **Text only.** Incoming images and audio attachments are ignored. Outbound replies are plain text parts (no effects, reactions, or rich decorations).
- **Public `/api/brain` is unauthenticated** by design for the tester, so its sender namespace is separated from SMS and state is capped to the last 5 turns. There is no rate limiting yet; add it before real production traffic.
- **Free-host limits.** Render's Free web service spins down when idle and only provides one instance; see the Render section above for cold-start and in-memory reset behavior.

## Files

```
fixflow-ai/
├── package.json
├── render.yaml         # Render Blueprint: one Free Node web service
├── .node-version       # Node 24.24.0 for Render
├── .env.example
├── .gitignore
├── README.md
├── public/
│   ├── index.html      # companion page with SMS CTA tokens
│   ├── styles.css
│   ├── app.js          # web tester (same brain, no innerHTML)
│   └── favicon.svg
├── src/
│   ├── index.js        # entry point: config, server listen
│   ├── app.js          # routes, CSP, webhook orchestration, page render
│   ├── brain.js        # deterministic command state machine
│   ├── webhook.js      # Standard Webhooks HMAC verification + replay guard
│   ├── linq.js         # Linq client + inbound payload extraction
│   ├── config.js       # env parsing (no secrets logged)
│   ├── redact.js       # phone/email redaction
│   └── turns.js        # last-5 turn log (redacted at insert)
└── test/
    ├── helpers.js      # ephemeral server, signed webhook, fake Linq
    ├── brain.test.js
    ├── linq.test.js
    ├── webhook.test.js
    └── http.test.js
```

## What still needs your Linq sandbox (not done here)

1. A Render Free web service from `render.yaml` (or another host that gives `POST /webhook` a public HTTPS URL). See "Deploy to Render" above.
2. A Linq sandbox phone number -> set `LINQ_SMS_NUMBER` so the public CTA switches from placeholder to a live `sms:+1...?&body=START` link.
3. A Linq Partner API token -> set `LINQ_API_TOKEN` so FixFlow can send replies to `chat_id`s. Without it, signed webhook events return 503 `linq_not_configured` and no job is mutated.
4. Create the webhook subscription from your Linq account/dashboard with `target_url` pointing at the public URL `https://<your-service-host>/webhook?version=2026-02-03`, subscribe to `message.received`, optionally bind `phone_numbers`, then put the returned `signing_secret` into `LINQ_WEBHOOK_SECRET`.
5. Optionally set `LINQ_AGENT_BOT_NUMBERS` to the same E.164 number to ignore events for other lines.
6. A real send/receive smoke test from a phone on the sandbox. None of steps 1-6 has been performed; no accounts were created, nothing was deployed, and no money was spent.
