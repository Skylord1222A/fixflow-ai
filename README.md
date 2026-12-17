# FixFlow AI

Text-to-job workbench for service shops (mechanics, electricians, plumbers). Shop owners run jobs over iMessage, RCS, or SMS - plus a WhatsApp sandbox channel sharing the same brain and state - with no app and no login. FixFlow AI replies in the same thread, typically in seconds, and never invents a confirmation or a payment.

Built for the Linq **Merry Shipmas** track. Deterministic brain, zero runtime dependencies, and a Render Free web service Blueprint for public deployment. **v2** adds per-sender currency detection/overrides and the WhatsApp sandbox channel. **v3** adds durable persistence via Supabase Free Postgres (with honest memory fallback) and deterministic plain-English intake alongside the existing commands, without changing the live iMessage/SMS/RCS flow. **v4** adds metadata-only image intake on iMessage/SMS/RCS and WhatsApp: photo count + attachment reference on jobs, pending-photo attach for an image sent alone, `Photos: n` on `STATUS`/`LIST`/`DONE`, and an optional mock photo count in the web tester. No media URLs are stored or exposed, and no diagnosis is made from photos. **v5** adds voice-note intake on WhatsApp and iMessage/SMS/RCS: Groq Whisper transcription (`whisper-large-v3-turbo`, zero dependencies) into a preview that changes nothing until you reply `YES` (`NO` cancels; 10-minute expiry; a new voice note replaces the previous preview). Audio bytes, media URLs, and transcripts are never stored in workspaces/turns; `/api/turns` records `[voice note]` only. **v6** adds location sharing: WhatsApp inbound `location` pin parts (`{type:"location", latitude, longitude, name?, address?}` with latitude -90..90 and longitude -180..180 validation) attach to the sender's latest open job, or wait as `pendingLocation` for that sender's next job; iMessage/SMS text fallback `LOCATION FF-001 <address/maps link>`; private `STATUS` location lines; and an optional outbound WhatsApp `location_request` prompt after a clean job reply only. Location is a one-time pin, not live tracking. Coordinates, address, and maps link are stored only in the job/pending workspace (Supabase workspace JSONB) and never in `/api/turns`, logs, or the public page; location turns record `location shared` only. Public page footer reads `local v6`.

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

- `GET /` - public companion page, zero login wall, SMS START button above the fold (placeholder until `LINQ_SMS_NUMBER` is set), and a web tester with an NGN-default currency selector plus an optional mock photo count (no upload).
- `GET /api/health` - 200 JSON with integration flags, a top-level `transcription: { configured }` boolean, plus a safe `persistence` status object (no secrets, no phone numbers).
- `GET /api/turns` - last 5 turns with phone numbers and emails redacted; voice-note turns store input `[voice note]` only (no transcript, URL, or key); location turns store input `location shared` only (no coordinates, address, or maps link).
- `POST /api/brain` - web tester that runs the exact same deterministic brain as SMS and WhatsApp.
- `npm test` - offline test suite (82 tests) with fake Linq/WhatsApp transports and signed webhook fixtures, including v6 location coverage.

## Currency

Amounts are stored as integer cents and formatted at render time in the sender's currency, so every surface matches:

| Surface | Formats in sender currency |
| --- | --- |
| `START` | States the active currency and shows the example amount (for example `₦250.00`) |
| `QUOTE` | `Quote recorded for FF-001: ₦250.00.` and the customer-ready quote |
| `STATUS` | `Quote:` line plus history notes (`Quote set at ...`, `Quote updated from ... to ...`) |
| `DONE` | Completion report quote line |
| `PAID` | Receipt payment and quote lines |
| `LIST` | Quote column for each open job |
| Companion page | Currency examples, selected tester currency, natural-language examples, and command reference |

Auto-detection from the sender's phone country prefix (each sender has their own workspace; `CURRENCY <CODE>` overrides that sender only):

| Sender prefix | Currency | Example for amount `250` |
| --- | --- | --- |
| `+234` | `NGN` (Nigerian Naira) | `₦250.00` |
| `+1` | `USD` (US Dollar) | `$250.00` |
| `+44` | `GBP` (British Pound) | `£250.00` |
| `+233` | `GHS` (Ghanaian Cedi) | `GHS 250.00` |
| `+254` | `KES` (Kenyan Shilling) | `KES 250.00` |
| `+27` | `ZAR` (South African Rand) | `ZAR 250.00` |
| any other prefix / unknown / username | `USD` fallback | `$250.00` |

- `CURRENCY NGN` / `CURRENCY USD` (also `GBP`, `GHS`, `KES`, `ZAR`) sets a persistent per-sender override.
- Changing currency re-renders existing quotes and history notes in the new currency; it does not re-record the quote.
- Invalid codes return a helpful `currency_format_error` listing supported codes and leave the currency unchanged.
- The web tester defaults to `NGN`; its selector sends an optional `currency` field on `POST /api/brain` and syncs from the `currency` response field (so typing `CURRENCY USD` updates the selector). New demo shops reset to `NGN`.

## Commands

Commands are case-insensitive. Whitespace is collapsed. Tickets are `FF-001`, `FF-002`, ... numbered **per sender**; every new sender starts at `FF-001`. Statuses move strictly `NEW -> QUOTED -> DONE -> PAID`.

| You text | Result |
| --- | --- |
| `START` | Welcome + example (`JOB: Jane Doe, brake pads grinding, high`) + command list, including the active currency |
| `JOB: <customer>, <issue>, <urgency>` | Creates next ticket as `NEW`. Urgency: `low`, `normal`, `high`, `urgent` |
| `QUOTE FF-001 <amount>` | Records quote in the sender's currency, status `QUOTED`, returns customer-ready quote text. Allowed in `NEW` or `QUOTED` (revision); rejected after `DONE`/`PAID` |
| `STATUS FF-001` | Status, customer, issue, urgency, `Photos: n`, private job location lines when shared (name, address, pin, maps link), quote, history trail |
| `DONE FF-001` | Requires a quote first. Sets `DONE`, returns completion report with `Photos: n`; states payment is not recorded yet |
| `PAID FF-001` | Requires `DONE` first. Sets `PAID`, returns receipt text. Repeated `PAID` returns the receipt without recording a second payment |
| `LIST` | Open jobs (everything not `PAID`) for that sender only, quotes in the sender's currency, and `Photos: n` on each line |
| `LOCATION FF-001 <address/maps link>` | v6 text fallback for iMessage/SMS/RCS and WhatsApp text: saves a one-time address or `http(s)` maps link on that ticket (up to 1000 chars). Rejected for `PAID` tickets; invalid input changes nothing |
| WhatsApp location pin | v6 inbound `{type:"location", latitude, longitude, name?, address?}` pin attaches to the sender's latest open job (or waits for the sender's next job when none is open) and replies with the saved job id. Invalid latitude/longitude is rejected honestly with no change |
| `CURRENCY NGN` / `CURRENCY USD` | Sets a per-sender display currency override (`NGN`, `USD`, `GBP`, `GHS`, `KES`, `ZAR` supported) |
| plain English (see below) | Natural job, quote, done, and paid intake using the same state machine and guards |
| anything else | Helpful error with an example; no state change |

## Natural-language intake (v3)

Plain-English messages are parsed deterministically (no LLM, no diagnosis or amounts invented) and run through the exact same state machine, history, and currency rendering as the commands:

| You text | Result |
| --- | --- |
| `Mrs Ada brought Camry, brake pads noisy, urgent` | Creates the next ticket (`NEW`) with customer `Mrs Ada`, issue `Camry, brake pads noisy`, urgency `urgent` |
| `Ada Bello brought Corolla brake pads noisy` | Same intake; missing urgency defaults to `normal` and the reply says it was defaulted |
| `quote 45000 for Mrs Ada` | Records a quote for the matching job using the sender's currency; accepts `₦30,000`, `NGN 30000`, etc. |
| `Mrs Ada job done` (also `Ada Bello job is finished`, `job done for Mrs Ada`) | Completion report, only if the job is quoted |
| `Mrs Ada paid` (also `Ada Bello has paid`, `payment received from Mrs Ada`) | Receipt, only if the job is `DONE` |

Honesty rules:

- Missing customer or issue for a job -> clarifying question (`job_clarify_customer` / `job_clarify_issue`), no ticket created.
- Missing amount or customer for a quote -> clarifying question (`quote_clarify_amount` / `quote_clarify_customer` / `quote_clarify_customer_and_amount`), no quote recorded. Unreadable amount -> `quote_amount_error`.
- Missing customer for done/paid -> clarifying question (`done_clarify_customer` / `paid_clarify_customer`), no status change.
- Unknown customer -> `customer_not_found`.
- Ambiguous customer (for example two jobs for `Mrs Ada`) -> `customer_ambiguous` lists the matching tickets and asks for the ticket command (`QUOTE FF-001 45000`). No job is guessed or mutated. Matching ignores titles such as `Mr`/`Mrs` and supports partial names; among multiple matches it prefers a single non-`PAID` active job.
- Explicit commands (`START`, `JOB:`, `QUOTE FF-...`, `STATUS`, `DONE`, `PAID`, `LIST`, `CURRENCY`) are still routed first and unchanged.

## Image intake (v4)

Attachment fields were read from the Linq docs before coding: iMessage `/channel/imessage/guides/messaging/attachments` and `/guides/webhooks/events`, and WhatsApp `/channel/whatsapp/guides/messaging/attachments`, `/guides/messaging/message-types`, `/guides/messaging/sending-messages`, and `GET /v1/parts/media`. Only documented fields are read.

| Channel | Exact recognized image shape | Stored metadata (Supabase workspace only) |
| --- | --- | --- |
| iMessage/SMS/RCS | `parts[]` entry `{ "type": "media", "id": "...", "filename": "...", "mime_type": "image/...", "url": "..." }`; job text is a separate `{ "type": "text", "value": "..." }` part (no caption field on media). Both `data.parts` and legacy `data.message.parts` are supported | `{ "id": <id>, "filename": <filename>, "mime_type": <mime_type> }` only |
| WhatsApp sandbox | One `data.message.parts` entry `{ "type": "media", "kind": "image", "caption": "...", "media_id": "...", "url": "...", "availability": "available" }` | `{ "media_id": <media_id>, "kind": "image", "caption": <caption>, "availability": <availability>, "receivedAt": <server receive time ISO> }` only (`caption` omitted when empty) |

How it behaves:

- **WhatsApp image + caption:** the `caption` is the job text and runs through the existing deterministic natural-language intake. A natural-job caption creates the next ticket with `Photos: 1` and stores only the safe fields above.
- **iMessage/SMS text + image:** the separate text part is the job text; the job attaches the photo metadata/count. Media parts never use a caption field.
- **Image alone:** no ticket is created. FixFlow replies `Who is the customer, and what is the issue?` (`intent: "photo_needs_details"`), stores safe photo metadata in that sender's pending list (up to 10), and attaches it to the next job created by the **same sender**. Other senders have separate pending lists. Pending photos survive restart when Supabase persistence is configured.
- **Unavailable WhatsApp photos:** `availability` values other than `available` (for example `unavailable`, `timed_out`, `capture_failed`) still keep the photo and still create the job from the caption when one is present. The photo is marked unavailable in the stored metadata and shown honestly as `Photos: n (u unavailable)` in the job-created reply, `STATUS`, `LIST`, and `DONE`. An unavailable image sent alone still asks the customer/issue question and reports the photo as unavailable.
- **`STATUS`, `LIST`, and `DONE`** always show `Photos: n` (0 when none), adding `(u unavailable)` when one or more photos are unavailable, including completion reports for already-`DONE` jobs.
- **No media URLs, no download:** inbound `url` values (iMessage CDN URLs and WhatsApp Bearer-authenticated attachment URLs) are dropped during extraction and never stored in workspaces or turns, returned by `/api/turns` or `STATUS`, put in replies, or logged. The webhook never downloads the image. For WhatsApp, `filename`, `mime_type`, `byte_size`, and `unavailable_reason` are not stored. Photo bytes are never uploaded or stored; replies remain text-only (except the optional v6 WhatsApp `location_request` prompt; no photo is ever sent).
- **No diagnosis:** FixFlow does not interpret image content and never claims a diagnosis from a photo. The clarification reply says so explicitly.
- **Non-image media:** WhatsApp documents, video, stickers, and unknown legacy part shapes are still ignored with `200 {"received":true,"ignored":"non_text_message"}` unless they also carry usable text. Audio is handled by the v5 voice-note intake above and incoming location pins by the v6 location sharing section below. iMessage non-image/non-audio media is ignored.
- **Delayed webhook delivery:** Linq may hold a WhatsApp `message.received` event for up to 10 minutes while capturing the attachment, so it can arrive after later messages. FixFlow does not discard it as stale; it processes it normally (photo or voice note) and keeps existing event-id dedupe.
- **Web tester mock:** `POST /api/brain` accepts an optional integer `photos` from `0` to `4` (default `0`). It creates metadata-only mock photos (`{ id, filename, mime_type }`) so a browser can exercise image + caption or image-only clarify without uploading anything. Invalid values return `400 {"error":"invalid_photos"}`. Image-only web turns record the safe input marker `[photo]` (or `[n photos]`).
- **Persistence:** `jobs[].photos` and `pendingPhotos` live in the existing Supabase workspace JSONB row, so no schema change is needed.

## Voice-note intake (v5)

Voice notes go through a transcribe -> preview -> confirm flow. Nothing in jobs, ticket numbering, quotes, payments, photos, or currency changes before `YES`.

| Channel | Recognized audio shape | Stored metadata (Supabase workspace / job only) |
| --- | --- | --- |
| WhatsApp sandbox | A `parts[]` entry with exact `type: "media"` and `kind: "audio"` (documented `availability`, `media_id`, `url`, etc.) | `{ "kind": "audio", "media_id": <id>, "availability": <availability>, "receivedAt": <ISO> }` only |
| iMessage/SMS/RCS | A `parts[]` media entry whose `mime_type` starts with `audio/` or whose `filename` ends in `.m4a` (both `data.parts` and legacy `data.message.parts`) | `{ "id": <id>, "filename": <filename>, "mime_type": <mime_type> }` only |

How it behaves:

- **Transcription:** server-side `POST https://api.groq.com/openai/v1/audio/transcriptions` with `Authorization: Bearer <GROQ_API_KEY>` (env only, never sent to the browser), multipart fields `model=whisper-large-v3-turbo`, `temperature=0`, `language=<GROQ_LANGUAGE>` (default `en`), and a prompt seeded with Nigerian English mechanic-workshop terms (job names, car models, brake pads, gearbox, alternator, radiator, shock absorber, naira amounts). Zero runtime dependencies: built-in `fetch`, `FormData`, and `Blob`.
- **Strict limits:** 20-second timeout per download/transcription and a 10 MB audio cap (checked before upload and while downloading). Redirects are rejected (`redirect: "error"`), and downloads are allowed only from trusted HTTPS origins: `https://whatsapp.messages.api.linqapp.com` for WhatsApp (with `Authorization: Bearer <LINQ_WHATSAPP_API_KEY>`) and `https://cdn.linqapp.com` / `https://api.linqapp.com` for iMessage/SMS (no API key). Audio `url` values are transient only: never logged, stored, persisted, returned, or serialized into extracted metadata.
- **Honest failure, never a fake transcript:** missing `GROQ_API_KEY`, HTTP 429/rate limit, network error, 20-second timeout, empty audio/transcript, unavailable WhatsApp audio, untrusted origin, rejected redirect, or oversized audio reply honestly that transcription failed/unavailable, ask the shop to type the job details, and create no job or pending preview. The reply never includes the key, URL, or upstream error body.
- **Preview before save:** a successful transcript runs through the exact existing deterministic command/natural-language intake on a cloned workspace to produce a preview (transcript, planned job/quote/done/paid change, or guard warning). The sender's pending preview is stored per sender (`pendingVoice`) with a 10-minute expiry and persisted in Supabase workspace JSONB.
- **`YES` / `NO`:** `YES` applies the pending transcript through the real brain path, so all existing guards still hold (`DONE` before quote, `PAID` before `DONE`, quote locked after `DONE`/`PAID`, duplicate/ambiguous customer checks). `NO` cancels and clears nothing else. An expired `YES` is rejected, the pending preview is cleared, and the reply asks for the voice note to be resent or the details typed. A new successful voice note replaces the previous pending preview. `YES`/`NO` with no pending preview fall through to normal input handling.
- **Unparseable transcript:** the reply shows the transcript and asks who the customer is and what the issue is; no job is created, no pending preview is stored, and the previous pending preview is cleared. No customer, amount, diagnosis, or urgency is invented beyond the existing deterministic default-urgency rule.
- **Voice metadata on jobs:** only applied (mutating) voice actions attach safe voice metadata (`voiceNotes`, capped at 10) to the job; guard refusals and unparseable notes attach nothing. Transcripts are never stored on jobs, and audio bytes are never stored anywhere.
- **Privacy:** `/api/turns` records voice turns with input `[voice note]` and a safe summary reply, never the transcript, audio URL, media bytes, or API key. `STATUS`, `LIST`, and `DONE` show no transcript/URL/key. Before `YES`, `pendingVoice` in that sender's persisted workspace holds the transcript plus safe metadata (cleared on `YES`, `NO`, expiry, or replacement); after `YES` the transcript is gone.
- **Dedupe and late webhooks:** voice events reuse existing event-id dedupe (`processing -> pending_send -> done`) and retry behavior, so a retry never re-downloads, re-transcribes, or creates a second job. A late-delivered WhatsApp webhook (for example after a long attachment capture) is processed normally, not discarded as stale.
- **Health/config:** `GET /api/health` exposes only `"transcription": { "configured": true|false }`; existing `integrations` keys are unchanged. Startup logs say only whether Groq transcription is configured and its language.

## Location sharing (v6)

A shared location is a **one-time pin, not live tracking**. Linq's WhatsApp message-types and sending-messages docs were read before coding the exact inbound `location` part and outbound `location_request` part shapes. Location details live only in the sender's workspace job (`job.location`) or pending slot (`pendingLocation`), which are saved in the existing Supabase workspace JSONB row (no schema change).

| Channel | Exact recognized shape | Stored location (workspace only) |
| --- | --- | --- |
| WhatsApp pin | `parts[]` entry `{ "type": "location", "latitude": <number>, "longitude": <number>, "name": <optional>, "address": <optional> }` | `{ "latitude": <number>, "longitude": <number>, "name": <optional>, "address": <optional>, "sharedAt": <ISO> }` on the job, or `pendingLocation` when no open job exists |
| iMessage/SMS/RCS + WhatsApp text fallback | `LOCATION FF-001 <address or http(s) maps link>` | `{ "address": <optional>, "mapsUrl": <http(s) URL>, "sharedAt": <ISO> }`; an address-only value derives a Google Maps search URL for display |

How it behaves:

- **Validation:** latitude must be a finite number from -90 to 90 and longitude from -180 to 180; both are required and never defaulted. A missing, non-number, out-of-range, or non-finite coordinate returns `intent: "location_invalid"` with an honest reply (`Nothing was saved.`), creates no workspace, and changes no job or pending location. Optional `name`/`address` are cleaned of control characters, whitespace-collapsed, and capped at 1000 chars.
- **Attach to latest open job:** a valid WhatsApp pin attaches to that sender's newest non-`PAID` job and replies `Location saved for FF-xxx.` plus `This is a one-time pin, not live tracking.` The reply names only the ticket id; it never echoes coordinates or address. A newer pin or `LOCATION` command replaces that job's saved location.
- **No open job -> pending:** if the sender has no open job (no jobs or all `PAID`), the pin is stored per sender in `pendingLocation` and replies `Location saved for your next job.` with the one-time-pin note. The next job created by that same sender (`JOB:`, natural language, or voice preview `YES`) receives the pending location and clears `pendingLocation`. Other senders are unaffected.
- **Text fallback:** `LOCATION FF-001 <address/maps link>` works on iMessage/SMS/RCS and WhatsApp text. It validates the ticket (`ticket_format_error` / `ticket_not_found`), refuses `PAID` tickets with `intent: "location_locked"` (`can't be changed. Nothing was saved.`), rejects blank/over-1000-char input and URLs with credentials or non-http(s) schemes, and accepts a plain address, a maps link, or both. Location command turns log input `location shared` only.
- **Private `STATUS`:** when a job has a location, the private `STATUS` reply adds `Location name: ...`, `Location address: ...`, `Location pin: lat, lng` (when shared as a pin), and `Maps link: ...` (the provided maps link, a pin link `https://maps.google.com/?q=lat,lng`, or a search link from the address). The turn log stores only the safe summary `Status sent for FF-001. Location details are hidden from the turn log.`
- **Optional WhatsApp `location_request`:** after a successful WhatsApp job-creation reply only (and only when the new job has no attached pending location), FixFlow best-effort sends one documented outbound part `{"parts":[{"type":"location_request","body":"..."}]}` to `POST {base}/chats/{chat_id}/messages` with the same auth and a separate `Idempotency-Key: fixflow-wa-<event_id>-location`. The prompt says the pin is one-time, not live tracking. If the text reply fails, the request is not sent; a retry first resends the reply (same key) and then sends the request. A failed `location_request` is logged with status only (never content) and never fails the job webhook. Transports without `sendLocationRequest`, non-job intents, and jobs with a pending location skip the request. The docs shape is clean and covered offline; live delivery has not been verified.
- **Privacy:** coordinates, address, and maps link are stored only in the job/pending workspace and shown only in the private `STATUS`/location reply; they are never in `/api/turns`, the turn log, logs, `/api/brain` turns, or the public page. WhatsApp pin and `LOCATION` turns record input `location shared` only; invalid-pin replies do not echo bad values; `location_request` bodies contain no location data.

## Persistence (v3)

Render's Free web service has an ephemeral filesystem (no persistent disk on the Free plan), so a local file or SQLite database would not survive restarts or redeploys. v3 therefore uses **Supabase Free Postgres** through its PostgREST REST API with Node's built-in `fetch` - still zero runtime dependencies and no credit card.

What is durable: per-sender workspaces (jobs, ticket numbering, currency override, structured history, job photo/voice metadata, job location, pending photo metadata, pending voice previews, and pending location) and the last turns feed. Webhook dedupe state remains in memory (see limitations).

Storage choice and limits (verify current numbers on Supabase's pricing page; free-tier terms can change):

- Free plan, no credit card required for project creation.
- Free tier is commonly 500 MB database storage, 1 GB file storage, 5 GB egress, and up to 2 active projects. FixFlow stores only small JSONB workspace rows and turn rows, well under 500 MB for a demo.
- Free projects pause after about 7 days without activity; resume them from the Supabase dashboard if that happens.

### Schema

Run this in the Supabase SQL editor once:

```sql
create table if not exists fixflow_workspaces (
  sender_key text primary key,
  data jsonb not null,
  updated_at timestamptz not null default now()
);

create table if not exists fixflow_turns (
  id bigint generated always as identity primary key,
  at timestamptz not null,
  channel text not null,
  sender text not null,
  input text not null,
  reply text not null,
  intent text not null,
  ticket_id text,
  created_at timestamptz not null default now()
);

alter table fixflow_workspaces enable row level security;
alter table fixflow_turns enable row level security;
```

With RLS enabled and no public policies, anon/public keys cannot read or write these tables; the server uses the Supabase secret key from `SUPABASE_SECRET_KEY` (`sb_secret_...`, sent on the `apikey` header only) or the legacy `SUPABASE_SERVICE_ROLE_KEY` JWT key (sent on both `apikey` and `Authorization: Bearer`) server-side only. Turns are redacted before they are written.

### Behavior at startup and on failure

At startup, `src/persistence.js` loads all workspaces and the last 5 turns before the HTTP server listens. `GET /api/health` reports a safe `persistence` object: `{ backend, durable, status, error? }` where `error` is only a short code such as `storage_timeout` or `storage_http_error` (never a key or URL).

| State | When | Behavior |
| --- | --- | --- |
| `not_configured` | `SUPABASE_URL` or key is blank | Runs in memory only; `backend: "memory"`, `durable: false` |
| `connected` | Startup load succeeded | `backend: "supabase"`, `durable: true`; workspaces/turns are written on each turn and restored on restart |
| `unavailable` | Store configured but startup load failed | Runs honestly in memory only and **disables writes** so it never overwrites remote data with a fresh state; `backend: "memory"`, `durable: false`, `error` set |
| `degraded` | A write fails after a connected start | The request still replies from memory, but `durable: false` and `status: "degraded"` with an error code until the next successful process start |

Writes happen before the Linq reply is sent so a crash after replying does not lose the turn; a persistence failure never blocks the reply.

### Guard rails (tested)

- `PAID` before `DONE` is refused: "is not marked DONE yet, so no payment was recorded."
- `DONE` before `QUOTE` is refused: "No completion was recorded."
- Quote revisions are recorded in history (`Quote updated from $A to $B`, or the sender's currency symbol/code).
- Sending `QUOTE` with the same amount is a no-op.
- `DONE`/`PAID` are terminal for quoting; `PAID` is terminal for `DONE`.
- `START`, `LIST`, `QUOTE`, `DONE`, `PAID`, `STATUS` never fabricate a ticket, payment, or confirmation.
- `CURRENCY` overrides affect only that sender's workspace and never leak across senders.

## HTTP API

### `GET /api/health`

```json
{
  "status": "ok",
  "service": "fixflow-ai",
  "version": "0.1.0",
  "brain": "deterministic",
  "time": "2026-12-16T00:00:00.000Z",
  "persistence": {
    "backend": "memory",
    "durable": false,
    "status": "not_configured"
  },
  "transcription": {
    "configured": false
  },
  "integrations": {
    "linqWebhookSecretConfigured": false,
    "linqApiTokenConfigured": false,
    "linqSmsNumberConfigured": false,
    "linqBotNumberFilterConfigured": false
  }
}
```

### `GET /api/turns`

Returns `{ "turns": [...], "count": n, "limit": 5 }`. Only the latest 5 turns. Every string is passed through phone/email redaction at insert time and again on read (`[redacted-phone]`, `[redacted-email]`). Media and location input markers are safe summaries: `[photo]`, `[n photos]`, `[voice note]`, and `location shared`; location values never appear in turns, and a `STATUS` turn for a job with a saved location stores a safe summary reply instead of the private location lines.

### `POST /api/brain`

Request: `{"sender":"demo-shop","message":"START","currency":"NGN"}` (`sender` optional, defaults to a shared `web-demo`; `message` required, max 1000 chars; `currency` optional, one of `NGN`, `USD`, `GBP`, `GHS`, `KES`, `ZAR`). `sender` is rejected above 128 chars or with control characters; an invalid `currency` returns 400 `invalid_currency`.

Response: `{"ok":true,"reply":"...","intent":"start","currency":"NGN"}`, plus `ticketId` when a ticket is involved. Errors are 400 JSON with `error` and `hint`.

The web tester always runs under a `web:` sender namespace (lowercased), for example `web:demo-shop`, which defaults to `NGN`. It cannot reach any phone-number tenant or another sender's tickets. `POST /api/brain` accepts plain English and commands. With persistence configured, demo workspaces and turns survive restarts; otherwise state is in memory only (honestly reported by `/api/health`).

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

Only `text` parts and documented image/audio `media` metadata are read (photo and audio metadata never include `url`; audio `url` exists only as a transient, non-serialized download source); other media is ignored.

### `POST /webhook/whatsapp`

The WhatsApp sandbox channel reuses the same deterministic brain, state machine, turn log, and Standard Webhooks verifier, with separate WhatsApp environment variables and a separate dedupe map. It never sends through the iMessage/SMS/RCS partner API.

- Signature: same Standard Webhooks rules as `/webhook` (`webhook-id`, `webhook-timestamp`, `webhook-signature`, `whsec_...` secret from `LINQ_WHATSAPP_WEBHOOK_SECRET`, 300-second guard).
- Event envelope read: `{id, type, timestamp, data}` where `type` must be `message.received`.
- Inbound fields read: `data.chat_id`, `data.customer`, `data.customer_kind`, and the fresh `data.message` snapshot (`id`, `direction`, `parts`, `from`). Text parts use `{type:"text", body:"..."}`. A documented image is one part `{type:"media", kind:"image", caption, media_id, url, availability}`: `caption` is treated as natural-language job text, only `media_id`, `kind`, `caption`, `availability`, and server receive time are stored, `url` is dropped, and non-`available` states still create jobs from the caption with the photo marked unavailable. An audio part is `{type:"media", kind:"audio", media_id, url, availability}`: only `kind`, `media_id`, `availability`, and receive time are stored in safe metadata; the transient `url` is used once for a trusted-origin Bearer-authenticated download and never stored, logged, or returned. A v6 location pin part is `{type:"location", latitude, longitude, name?, address?}`: valid coordinates attach to the sender's latest open job or wait as pending for the next job, invalid pins are rejected with nothing saved, and location turn input stores `location shared` only. Only documented `type:"media"` image/audio shapes (not arbitrary `type:"image"` or `type:"audio"` shapes) are recognized.
- Outbound replies: `POST {base}/chats/{chat_id}/messages` with `Authorization: Bearer <LINQ_WHATSAPP_API_KEY>`, `Content-Type: application/json`, optional `Idempotency-Key`, and body `{"parts":[{"type":"text","body":"..."}]}`. Default base is `https://whatsapp.messages.api.linqapp.com/v1`; successful `202` JSON is returned as-is. The only other outbound part is the optional v6 `{"parts":[{"type":"location_request","body":"..."}]}` prompt sent best-effort after a clean job-creation reply, with `Idempotency-Key: fixflow-wa-<event_id>-location`.

| Condition | Status | Body |
| --- | --- | --- |
| WhatsApp webhook secret not configured | 503 | `{"error":"whatsapp_webhook_not_configured"}` |
| Bad/missing/stale signature | 401 | `{"error":"invalid_signature"}` |
| Invalid JSON / payload | 400 | `{"error":"invalid_payload"}` |
| Non-`message.received` event | 200 | `{"received":true,"ignored":"unsupported_event"}` |
| Outbound (`direction: "outbound"`) message | 200 | `{"received":true,"ignored":"own_message"}` |
| Missing/blank text and no usable image, audio, or location part (documents, video, stickers, unknown part shapes) | 200 | `{"received":true,"ignored":"non_text_message"}` |
| WhatsApp API key missing | 503 | `{"error":"whatsapp_not_configured"}` |
| Processed and reply sent | 200 | `{"received":true,"duplicate":false,"intent":"..."}` |
| Duplicate `id` already handled | 200 | `{"received":true,"duplicate":true}` |
| Duplicate while first delivery is mid-send | 200 | `{"received":true,"duplicate":true,"processing":true}` |
| Reply send failed | 500 | `{"error":"reply_send_failed"}` |

Duplicate delivery uses the event `id` (falling back to the verified `webhook-id`). Retries after a failed send resend the stored reply with the same `Idempotency-Key` (`fixflow-wa-<event_id>`) and never re-run the brain; if the original event was a clean job creation with an eligible optional location request, the retry also sends that request (with `fixflow-wa-<event_id>-location`) after the reply succeeds.

WhatsApp sender keys are canonicalized as `whatsapp:+<digits>` for phone customers (so country-prefix currency detection works, for example `+234` -> `NGN`) or `whatsapp:<username>` for username customers (unknown prefix -> `USD`). Turns log channel `whatsapp` and redact raw phone numbers the same way as SMS.

## Linq integration (for when you connect a sandbox)

Nothing here has been called against a live Linq account. Fields and endpoints were taken from the docs and the reference repo before writing any Linq code:

- Reference repo: `https://github.com/linq-team/ai-agent-example`
  - `src/linq/client.ts`: `POST ${LINQ_API_BASE_URL}/chats/{chatId}/messages`, `Authorization: Bearer ${LINQ_API_TOKEN}`, `Content-Type: application/json`, body `{"message":{"parts":[{"type":"text","value":"..."}],"idempotency_key":"..."}}`. Response shape `{chat_id, message:{id, ...}}`. `LINQ_API_BASE_URL` defaults to `https://api.linqapp.com/api/partner/v3`.
  - `src/webhook/handler.ts` / `src/webhook/types.ts`: legacy inbound payload fields listed above.
- Linq docs (`https://docs.linqapp.com/channel/imessage/llms.txt`): webhook Standard Webhooks headers and verification, `event_id` dedupe on at-least-once delivery, 10-second webhook response timeout, `2026-02-03` `message.received` fields, and webhook subscription creation (`POST /v3/webhook-subscriptions` with `target_url`, `subscribed_events`, optional `phone_numbers`; returns `signing_secret` once; docs recommend `?version=2026-02-03` on the target URL).

The only fields this repo sends to Linq iMessage/SMS/RCS are `message.parts` (text part only) and `message.idempotency_key`. No optimistic fields, no guessed parameters. (The WhatsApp sandbox uses its own client and documented text/optional `location_request` parts.)

`src/linq.js` exposes `createLinqClient({ apiToken, baseUrl, fetchImpl, timeoutMs })`. Network failures throw a status-only error; the bearer token, request body, and phone numbers are never included in errors or logs.

### WhatsApp sandbox integration (built from the docs, not yet live)

Source read before coding: `https://docs.linqapp.com/channel/whatsapp/llms.txt` (and its linked WhatsApp sandbox, authentication, concepts, sending, webhooks, events, and OpenAPI pages).

- Sandbox page: `https://zero.linqapp.com/sandbox/whatsapp`.
- Auth: sandbox API key `sk_sbx_...` (shown once when link is created; resetting invalidates the old key). This is separate from the iMessage/SMS/RCS `LINQ_API_TOKEN`.
- Base URL: `https://whatsapp.messages.api.linqapp.com/v1`.
- Send endpoint used: `POST /v1/chats/{chat}/messages` with `Idempotency-Key` header and body `{"parts":[{"type":"text","body":"..."}]}`; documented response `AcceptedMessage` (`202`). The optional v6 location prompt uses the same endpoint with body `{"parts":[{"type":"location_request","body":"..."}]}` (body required, max 1024 chars; no location data in the prompt).
- Inbound location part documented as `{type:"location", latitude, longitude, name?, address?}` with required numeric latitude -90..90 and longitude -180..180 and optional name/address up to 1000 chars; invalid or missing coordinates are never defaulted and are rejected locally with nothing saved.
- Webhook registration used: `POST https://whatsapp.messages.api.linqapp.com/v1/webhook_endpoints` with `Authorization: Bearer <sandbox key>` and JSON `{"url":"https://<your-service-host>/webhook/whatsapp"}`; response returns the endpoint `id` and signing `secret` (`whsec_...`) once. Optional `event_kinds: ["message.received"]` restricts delivery to inbound messages.
- Webhook events use Standard Webhooks signatures, so the existing `src/webhook.js` verifier is reused.
- Sandbox constraints documented: one linked phone per org; QR/link valid for 30 minutes; first visit turns the sandbox on; 100 accepted sends per org lifetime; free-form replies only within the 24-hour customer window (a `START <code>` message counts); at most one send per second per org; one webhook endpoint per org; 30-day sandbox content/event history; `STOP` ends the link, key, and webhooks.
- `src/whatsapp.js` exposes `createWhatsappClient({ apiKey, baseUrl, fetchImpl, timeoutMs })`; errors carry only the HTTP status, never the key, message text, or customer id.

None of the WhatsApp code has been exercised against a live Linq sandbox in this repo; offline tests use signed fixtures and a fake WhatsApp transport.

## Public page

`GET /` is a single hand-built HTML page served from `public/` with a strict CSP (`default-src 'self'; script-src 'self'; style-src 'self'; ...`). No inline scripts or styles.

- With a valid E.164 `LINQ_SMS_NUMBER`: the hero CTA is `<a id="text-start" href="sms:+1...?&body=START" data-sms-state="live">` and the top badge reads `TEXT-TO-JOB LIVE`.
- Without one: the CTA has `data-sms-state="pending"`, `aria-disabled="true"`, `href="#sandbox-pending"`, the label `SMS START button pending`, and a visible note that the sandbox number is pending. It never pretends to be a live SMS link.
- The web tester uses `textContent` only, persists a random `shop-xxxx` client ID in `localStorage`, and calls `POST /api/brain`. It accepts commands and plain English, with example chips for both. Its currency selector defaults to `NGN`, persists the chosen currency locally, sends `currency` with each message, and resets to `NGN` on **New demo shop**. The optional **Mock photos** selector (0, 1, or 2) sends a `photos` count with the next message only, resets to 0 after a successful reply, and lets you test image + caption or image-only clarify without any upload.
- The hero phone visual and command table show both plain-English and command examples plus currency examples (`₦250.00`, `$250.00`, `£250.00`, `GHS 250.00`, `KES 250.00`, `ZAR 250.00`), the `CURRENCY NGN` override row, photo-intake rows, voice-note preview/YES/NO rows and limits, v6 location rows (`LOCATION FF-001 12 Main St, Ikeja`, WhatsApp location pin behavior, one-time pin not live tracking, private `STATUS`, and `location shared` turns privacy), and `Photos: n` output on `STATUS`/`LIST`/`DONE`. The page copy explains durable Supabase persistence, metadata-only photo storage, voice-note confirm-before-save limits, one-time location limits/privacy, and the honest in-memory fallback. The footer reads `local v6`.

## Environment variables

| Variable | Purpose |
| --- | --- |
| `PORT` | Local port (default 3000). On Render, Render injects `PORT` (default 10000); do not set it yourself |
| `LINQ_SMS_NUMBER` | E.164 number used for the public `sms:` CTA and shown as the SMS line. Leave blank until you have your sandbox number |
| `LINQ_API_TOKEN` | Bearer token for sending Linq iMessage/SMS/RCS messages |
| `LINQ_WEBHOOK_SECRET` | `whsec_...` signing secret from the Linq webhook subscription |
| `LINQ_AGENT_BOT_NUMBERS` | Optional comma-separated E.164 allowlist of bot lines; leave blank to accept webhook events for any line |
| `LINQ_API_BASE_URL` | Optional override; defaults to `https://api.linqapp.com/api/partner/v3` |
| `LINQ_WHATSAPP_API_KEY` | WhatsApp sandbox API key (`sk_sbx_...`). Leave blank until you link the sandbox |
| `LINQ_WHATSAPP_WEBHOOK_SECRET` | `whsec_...` signing secret returned when the WhatsApp webhook endpoint is created |
| `LINQ_WHATSAPP_API_BASE_URL` | Optional override; defaults to `https://whatsapp.messages.api.linqapp.com/v1` |
| `GROQ_API_KEY` | Optional Groq API key for voice-note transcription (server-side only; never sent to the browser). Leave blank to answer voice notes honestly with "please type it" and create no job |
| `GROQ_LANGUAGE` | Optional language hint for Groq Whisper (default `en`). The prompt handles Nigerian English mechanic-workshop terms |
| `SUPABASE_URL` | Optional Supabase project URL (`https://<project-ref>.supabase.co`, no `/rest/v1`). Leave blank to run in memory only |
| `SUPABASE_SECRET_KEY` | Recommended Supabase secret key (`sb_secret_...`), server-side only. Sent on the `apikey` header. Leave blank to run in memory only |
| `SUPABASE_SERVICE_ROLE_KEY` | Legacy alternative to `SUPABASE_SECRET_KEY`: old `service_role` JWT key (`eyJ...`). If both are set, `SUPABASE_SECRET_KEY` wins |

Secrets are read server-side only and are never rendered into HTML, API responses, or logs. The server logs only configuration booleans (including separate WhatsApp webhook/reply and Groq transcription booleans) and the persistence state/error code. `.env.example` contains blank placeholders only (`GROQ_API_KEY=`, `GROQ_LANGUAGE=en`); never commit `.env`.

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
- **Persistence depends on Supabase.** With `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` set and the two tables created, jobs, ticket counters, currency overrides, history, and last-5 turns survive spin-down, restart, and redeploy. Without them (or if Supabase is unreachable/paused at startup), the app runs honestly in memory only and `/api/health` reports `durable: false` plus the status/error code. Webhook dedupe state always remains in memory, so an event redelivered after a process restart could be processed again (Linq's own idempotency key on sends still guards duplicate outbound messages per event).
- **Free quotas.** 750 Free instance hours per workspace per month; exhausting included outbound bandwidth without a payment method suspends Free services for the month. Supabase Free projects can pause after about 7 days of inactivity; resume in the Supabase dashboard.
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
   - `LINQ_WHATSAPP_API_KEY` - optional; your WhatsApp sandbox `sk_sbx_...` key. Leave blank until the sandbox is linked.
   - `LINQ_WHATSAPP_WEBHOOK_SECRET` - optional; the `whsec_...` secret returned when you create the WhatsApp webhook endpoint. Leave blank until then.
   - `GROQ_API_KEY` - optional; Groq API key for voice-note transcription. Leave blank to answer voice notes honestly with "please type it" and create no job.
   - `GROQ_LANGUAGE` - optional; language hint for Groq Whisper (default `en`).
   - `SUPABASE_URL` - optional; your Supabase project URL after creating the free project and two tables (see Persistence above). Leave blank to run in memory only.
   - `SUPABASE_SECRET_KEY` - optional; the Supabase secret key (`sb_secret_...`). Legacy `SUPABASE_SERVICE_ROLE_KEY` is also accepted if added manually in Render **Environment**. Leave blank to run in memory only.
   - Do not add `PORT`; Render injects it.
5. Review the plan (one Free web service named `fixflow-ai`, region Oregon) and click **Deploy Blueprint**.
6. When the logs show `[fixflow] listening on 0.0.0.0:...`, open the service URL shown in the dashboard (normally `https://fixflow-ai.onrender.com`, with a suffix if that name is taken): `/api/health` should return 200 JSON and `/` should load the page.
7. In Linq, create or update the iMessage/SMS/RCS webhook subscription with `target_url` `https://<your-service-host>/webhook?version=2026-02-03` and event `message.received`. Put the returned signing secret into `LINQ_WEBHOOK_SECRET` via Render Dashboard -> your service -> **Environment** -> edit/save, then let Render deploy the change.
8. For WhatsApp, open `https://zero.linqapp.com/sandbox/whatsapp`, turn the sandbox on, create the link/QR, scan it with WhatsApp, and send the prefilled `START <code>` message unchanged. Copy the `sk_sbx_...` API key into `LINQ_WHATSAPP_API_KEY` in Render **Environment**. Create the WhatsApp webhook endpoint (see the WhatsApp dashboard instructions or `POST https://whatsapp.messages.api.linqapp.com/v1/webhook_endpoints` with `{"url":"https://<your-service-host>/webhook/whatsapp"}`), copy the returned `whsec_...` secret into `LINQ_WHATSAPP_WEBHOOK_SECRET`, and let Render redeploy.
9. For durable persistence, create a free Supabase project (no card), run the schema SQL from the Persistence section in the SQL editor, and set `SUPABASE_URL` and `SUPABASE_SECRET_KEY` in Render **Environment**. Then `/api/health` should show `"persistence":{"backend":"supabase","durable":true,"status":"connected"}` and jobs should survive a manual redeploy/restart.
10. From a phone, text `START` to the Linq iMessage/SMS/RCS sandbox number (or the WhatsApp sandbox after linking), then run `JOB: ...` or plain English (`Mrs Ada brought Camry, brake pads noisy, urgent`, `quote 45000 for Mrs Ada`, `Mrs Ada job done`, `Mrs Ada paid`); check `/api/turns` and the public page. Amounts follow the sender's country prefix unless `CURRENCY <CODE>` overrides them. For voice notes, set `GROQ_API_KEY` (optional `GROQ_LANGUAGE`), send a WhatsApp audio note or iMessage/SMS `audio/*`/`.m4a` attachment, check the preview, then reply `YES` to save or `NO` to cancel. For location, send a WhatsApp location pin to a sender with an open job (and with none, then create one) or text `LOCATION FF-001 <address or maps link>` from iMessage/SMS, run `STATUS FF-001` privately, and confirm `/api/turns` shows `location shared` only and no coordinates/address/maps link; also check whether the optional WhatsApp `location_request` prompt is accepted by the sandbox.

`sync: false` values are prompted for only on initial Blueprint creation; later Blueprint syncs ignore them, so rotate secrets in the service's **Environment** tab. They are not added to preview environments. To skip the Blueprint, create a service with **New > Web Service**, set Build Command `npm install --no-audit --no-fund`, Start Command `npm start`, health check path `/api/health`, and the same environment variables (still without setting `PORT`).

## Privacy and logging

- No raw phone numbers in logs: turn logs redact phone/email at insert and on read; webhook handlers log only status-only/redacted errors. A failed optional WhatsApp `location_request` logs only `[fixflow] WhatsApp location request failed: status <code>`, never the part body or upstream message.
- No raw request bodies or headers are logged.
- Inbound media `url` values (Linq CDN or authenticated WhatsApp attachment URLs) are dropped during extraction and never stored in workspaces or turns, returned by APIs, or logged. For voice notes the URL exists only as a transient non-serialized download source within the request; only safe photo/voice metadata is persisted. Image-only turns use the marker `[photo]`; voice-note turns store input `[voice note]` and a safe summary reply, never the transcript, audio bytes, URL, or key.
- **Location privacy (v6):** coordinates, address, and maps link are stored only in that sender's workspace job (`job.location`) or pending slot (`pendingLocation`), persisted in the Supabase workspace row only. They never go into `/api/turns`, the turn log, logs, `/api/brain` turns, or the public page. WhatsApp pin and `LOCATION` command turns use input `location shared`; invalid-pin replies do not echo supplied values; `STATUS` for a job with a location stores only the safe summary turn reply. The optional outbound `location_request` prompt contains generic text only.
- Audio bytes are streamed/held in memory only for the transcription request and are never written to workspaces, Supabase, turns, logs, or replies.
- `GET /api/turns` redacts phone numbers (international `+...` and US-style local formats) and emails.
- Webhook requests are rejected unless the Standard Webhooks signature verifies and the timestamp is within 300 seconds. The same applies to `/webhook/whatsapp` with its own secret.
- The public web tester cannot address SMS tenants because its sender is prefixed with `web:`.

## Known limitations (v6)

- **Location is one-time, not live tracking.** A WhatsApp pin or `LOCATION` text stores one location point/address on the latest open job (or pending for the next job); newer locations overwrite it, there is no continuous tracking, update history, geocoding verification, route/distance calculation, or reverse-geocoded name. Latitude/longitude must be numeric and in range (-90..90, -180..180); anything else is rejected with `location_invalid` and nothing saved. `pendingLocation` is per sender and has no expiry; a newer pin replaces it. Text fallback accepts a plain address or `http(s)` maps link up to 1000 chars and derives a Google Maps search link from an address, without checking that the address exists or is reachable. `PAID` tickets lock location changes. Location details appear in the private `STATUS` reply only, and `/api/turns` records `location shared` plus a safe summary; the optional WhatsApp `location_request` prompt is docs-shaped and offline-tested only, sent best-effort after a clean WhatsApp job-creation reply when no pending location is attached. Live WhatsApp pin delivery and `location_request` acceptance have not been verified.
- **Voice notes need Groq and confirm-before-save.** Voice-note transcription calls Groq Whisper (`whisper-large-v3-turbo`) over the network; without `GROQ_API_KEY` or when Groq is rate-limited/unavailable/returns empty or invalid text, FixFlow says so honestly, asks the shop to type the details, and creates no job. Limits are 20 seconds and 10 MB per note. A preview is pending per sender for 10 minutes; `YES` applies the transcript through the existing deterministic parser/guards, so unusual wording may come back unparseable with the transcript shown and a request for customer + issue. Audio is transcribed, not interpreted for diagnosis; no customer, amount, or issue is invented. Audio bytes are never stored, media URLs are never stored/logged/returned, and `/api/turns` shows `[voice note]` only. The browser tester has no audio upload.
- **Photo metadata only.** FixFlow counts images and stores only the corrected safe metadata: WhatsApp `media_id`, `kind`, `caption`, `availability`, and server receive time; iMessage `id`, `filename`, `mime_type`. It does not download, store, or forward photo bytes, never stores media URLs, and does not analyze image content or make any diagnosis claim.
- **Pending photos are simple and capped.** An image sent alone waits for the next job created by the same sender; pending photos are capped at 10 per sender, are not expired by age, and are attached only when a new job is actually created (failed validation keeps them pending). Unavailable photos are kept, marked unavailable, and counted honestly. Non-image/non-audio attachments (documents, video) are still ignored. A delayed WhatsApp webhook (up to 10 minutes while Linq captures media) is processed normally, not discarded as stale.

- **Persistence needs Supabase.** Render Free has no persistent disk, so durable state relies on a Supabase Free project and its PostgREST API. If credentials are missing or the project is unreachable at startup, FixFlow falls back to memory only, disables writes, and reports `durable: false` on `/api/health`; a write failure after a connected start marks persistence `degraded` while still answering from memory.
- **Webhook dedupe is in memory.** Dedupe maps for iMessage/SMS and WhatsApp are not persisted, so an event redelivered across a process restart could be processed again. Outbound Linq sends still carry the same deterministic idempotency key per event.
- **Natural language is pattern-based, not an LLM.** It covers common job/quote/done/paid phrasing plus clarifying questions and ambiguity checks. Unusual wording falls back to the helpful unknown-input message; it never guesses a customer, amount, diagnosis, or payment.
- **No LLM.** The brain is fixed deterministic rules. No Anthropic/OpenAI dependency, no API keys needed for the brain.
- **Text replies plus one optional prompt.** Outbound replies are plain text parts except the optional v6 WhatsApp `location_request` prompt; there are no effects, reactions, rich decorations, or outbound media.
- **Currency detection is prefix-based.** Only the listed country calling codes are mapped; other prefixes fall back to USD, and a sender can always override with `CURRENCY <CODE>`. Amounts store major units with two decimals in the selected currency - no FX conversion is performed.
- **WhatsApp sandbox limits.** The WhatsApp channel uses Linq's sandbox API (separate key, 100 accepted sends lifetime, free-form replies only within the 24-hour customer window, one send/sec, one webhook per org, one linked phone). It has only been tested offline with mocks; live linking and webhook delivery have not been verified here.
- **Public `/api/brain` is unauthenticated** by design for the tester, so its sender namespace is separated from SMS and state is capped to the last 5 turns. There is no rate limiting yet; add it before real production traffic.
- **Free-host limits.** Render's Free web service spins down when idle and only provides one instance, and Supabase Free projects can pause after about 7 days of inactivity; see the Persistence and Render sections above.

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
│   ├── index.html      # companion page with SMS CTA tokens, currency examples, tester selectors, photo/voice/location copy, v6 footer
│   ├── styles.css
│   ├── app.js          # web tester (same brain, no innerHTML, currency + mock photo count)
│   └── favicon.svg
├── src/
│   ├── index.js        # entry point: config, persistence init, server listen
│   ├── app.js          # routes, CSP, SMS + WhatsApp webhook orchestration, voice pipeline, location handling/request, page render
│   ├── brain.js        # deterministic command + natural-language state machine + photo metadata + voice preview/YES/NO + location attach/pending/STATUS
│   ├── natural.js      # deterministic plain-English parsing and customer matching
│   ├── voice.js        # Groq Whisper client + trusted-origin audio download + safe voice metadata
│   ├── location.js     # v6 location validation/sanitizers, pin/text parsing, maps links, STATUS lines
│   ├── store.js        # Supabase PostgREST persistence adapter
│   ├── persistence.js  # startup hydration, write-through, honest fallback status
│   ├── currency.js     # country-prefix currency detection and formatting
│   ├── webhook.js      # Standard Webhooks HMAC verification + replay guard
│   ├── linq.js         # Linq iMessage/SMS/RCS client + inbound payload/text/image/audio metadata extraction
│   ├── whatsapp.js     # WhatsApp sandbox v1 client + inbound payload/text/image/audio/location metadata extraction + location_request
│   ├── config.js       # env parsing (no secrets logged)
│   ├── redact.js       # phone/email redaction
│   └── turns.js        # last-5 turn log (redacted at insert, restorable)
└── test/
    ├── helpers.js      # ephemeral server, signed webhooks, fake Linq/WhatsApp (incl. locationRequests)
    ├── brain.test.js
    ├── currency.test.js
    ├── natural.test.js      # natural job/quote/done/paid, clarifications, ambiguity
    ├── persistence.test.js  # fake Supabase restart, fallback, degraded, key safety
    ├── linq.test.js
    ├── webhook.test.js
    ├── whatsapp.test.js
    ├── http.test.js
    ├── images.test.js       # image+caption, image alone clarify/attach, photo counts, no URL exposure
    ├── voice.test.js        # mocked download/Groq: preview, YES/NO, expiry, guards, privacy, limits
    └── location.test.js     # v6 pin attach/pending/invalid, text fallback, STATUS privacy, turns/logs/page privacy, optional location_request
```

## What still needs your Linq sandbox (not done here)

1. A Render Free web service from `render.yaml` (or another host that gives `POST /webhook` and `POST /webhook/whatsapp` public HTTPS URLs). See "Deploy to Render" above.
2. A Linq sandbox phone number -> set `LINQ_SMS_NUMBER` so the public CTA switches from placeholder to a live `sms:+1...?&body=START` link.
3. A Linq Partner API token -> set `LINQ_API_TOKEN` so FixFlow can send iMessage/SMS/RCS replies to `chat_id`s. Without it, signed webhook events return 503 `linq_not_configured` and no job is mutated.
4. Create the webhook subscription from your Linq account/dashboard with `target_url` pointing at the public URL `https://<your-service-host>/webhook?version=2026-02-03`, subscribe to `message.received`, optionally bind `phone_numbers`, then put the returned `signing_secret` into `LINQ_WEBHOOK_SECRET`.
5. Optionally set `LINQ_AGENT_BOT_NUMBERS` to the same E.164 number to ignore events for other lines.
6. For WhatsApp: open the Linq WhatsApp sandbox dashboard, create and scan the link, send the prefilled `START <code>` message, copy the sandbox API key into `LINQ_WHATSAPP_API_KEY`, create the webhook endpoint targeting `https://<your-service-host>/webhook/whatsapp`, and put its `whsec_...` secret into `LINQ_WHATSAPP_WEBHOOK_SECRET` (for example via Render **Environment**).
7. Optionally set `GROQ_API_KEY` (and `GROQ_LANGUAGE`) so voice notes are transcribed into previews; reply `YES` or `NO` from the phone to confirm/cancel.
8. A real send/receive smoke test from a phone on the sandbox (iMessage/SMS/RCS and WhatsApp), including sending an image with a natural-language caption, an image alone, a voice note through preview -> `YES`/`NO`, and v6 location (a WhatsApp pin with an open job and with no open job, the `LOCATION FF-001 <address or maps link>` text fallback, private `STATUS`, `/api/turns` privacy, and optional `location_request` delivery). None of steps 1-8 has been performed for v6; the v6 location changes (and v5 voice intake) are built and verified offline with mocked transports/downloads and Groq only, nothing was deployed here, and no money was spent. Live Linq attachment/audio/location delivery, live `location_request` acceptance, and live Groq transcription have not been verified.
