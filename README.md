# Doorman.ai server

Doorman.ai is an AI doorman for a website. People talk to it in chat and by voice. Personal agents talk to it over PACT, the Personal Agent Protocol, using `/.well-known/poppy.json`. A site may also publish MCP on its own host. This server does not serve MCP, and it does not depend on a site builder's private API path.

One deployment can answer for several sites. You list them in the `DOORMAN_SITES` environment variable, each with its own subdomain, so a real site's details live in your hosting project and not in this repository. Rows are kept apart by site id. They share one database.

Without `DOORMAN_SITES`, the server answers for an example site on `agent.example.com` (`https://www.example.com/`). Set `DOORMAN_SITES` before you deploy.

**Setting up a server?** Follow [docs/setup.md](docs/setup.md), step by step. `npm run setup` asks a few questions and prints the `DOORMAN_SITES` value and the other settings to paste into Vercel.

This repository is [doorman-server](https://github.com/drmn-ai/doorman-server). The WordPress plugin is [wp-doorman-ai](https://github.com/drmn-ai/wp-doorman-ai). The Personal Agent client is [poppy-client](https://github.com/drmn-ai/poppy-client). Install guides: [drmn.ai/docs](https://drmn.ai/docs) and [doorman-install.md](https://drmn.ai/docs/doorman-install.md).

## License

Apache License 2.0. See [LICENSE](LICENSE). Copyright 2026 Arnaud Budkiewicz.

## Architecture

- **The site** stays on its own domain. A script tag at the end of `<body>` loads the widget from the agent host. There is no `embed.js` file to copy. The server generates it.
- **This service** answers on the agent subdomain (`agent.example.com` in the example). It reads public pages from the site's sitemaps (see [Crawl](#crawl)), answers visitors and personal agents from those pages, and serves `/.well-known/poppy.json` on the agent host. `organization.domain` on that document is the agent host.
- **Vercel** runs it. `vercel.json` builds with `npm ci` and `npm run typecheck`, serves `public/`, and sends every path except `/assets/*` to `api/index.ts` (60s). `api/maintain.ts` is a private scheduled function with no public URL. It runs at 10:17 UTC (`17 10 * * *`): recrawl, close conversations idle for a day, delete closed ones after 90 days, delete resolved leads past the interval a managed site published (see [Resolved-lead expiry](#resolved-lead-expiry)), and drop expired cache rows. `npm run maintain` runs the same job by hand or on another host.
- **Postgres** holds sessions, conversations, pages, captured leads, and rate-limit counters. The driver uses `prepare: false`, so a pooled URL works. Tables are created on the first request and by `npm run migrate`. There is no migrations directory. The schema is `SCHEMA` in `src/store.ts`.

Chat and voice are chosen separately. Claude uses the native [Messages API](https://platform.claude.com/docs/en/api/messages/create). Other chat providers use an OpenAI-compatible `POST {ai.base_url}/chat/completions` with the key named by `ai.api_key_env`. The example site uses xAI (`https://api.x.ai/v1`, `grok-4.7`, `reasoning_effort: low`). Any host that speaks that chat API works: set `ai.base_url`, `ai.model`, and `ai.api_key_env`. That includes OpenAI (`https://api.openai.com/v1`, for example `gpt-6.2-sol`) and Gemini through Google's OpenAI-compatible address (`https://generativelanguage.googleapis.com/v1beta/openai/`, for example `gemini-3.8-flash`). GPT-5, GPT-6, Gemini 3 and later, and Grok get `reasoning_effort: low`. Voice does not follow that host. `voice_provider` is `xai` by default (Grok Voice), `openai` (OpenAI Realtime over WebRTC), `gemini` (Gemini Live), `deepgram` for [Deepgram's Voice Agent](https://developers.deepgram.com/docs/build-a-voice-agent), or `vapi` for a Vapi web call (opt-in). See [Voice providers](#voice-providers).

The assistant gives information from public pages. It cannot book, sign up, or change accounts. When it cannot answer, or the visitor wants a person (pricing, a demo, a booking, a callback), it can ask for an email and save that request. See [Lead capture](#lead-capture).

## Quick start

Needs Node.js 22.18 or newer.

```sh
git clone https://github.com/drmn-ai/doorman-server
cd doorman-server
npm ci
npm run typecheck
```

`npm test` needs Postgres at `TEST_DATABASE_URL`. If that variable is unset, the default is `postgres://doorman:doorman@localhost:5432/doorman_test`. Do not point tests at a production database.

`DOORMAN_PLUGIN_DIR` is optional. When it is unset, tests still pass. When it points at a [wp-doorman-ai](https://github.com/drmn-ai/wp-doorman-ai) checkout whose `assets/` folder contains `widget.js` and `mic-worklet.js`, those tests also check that `public/assets` matches that checkout. `npm run sync-assets -- /path/to/wp-doorman-ai` copies those two files here.

```sh
npm run migrate   # needs DATABASE_URL or POSTGRES_URL
npm test
npm run dev       # DATABASE_URL, optional DOORMAN_DOMAIN, TLS_CERT, TLS_KEY
```

Copy [`.env.example`](.env.example) to `.env` for a local run. `.gitignore` ignores `.env*` and keeps `.env.example`.

`DOORMAN_ALLOW_PRIVATE=1` is local only. It lets the crawler and other outbound fetches use loopback and private addresses. Never set it in production.

`DOORMAN_AI_BASE_URL` points chat, and xAI voice, at a stand-in base URL for a local test. It must use `https://` unless `DOORMAN_ALLOW_PRIVATE=1` is set. It does not change a Deepgram voice endpoint. Do not use the stand-in in production.

Relative imports keep a `.ts` extension. Node 22.18 and later strip types and load those files as they are. `rewriteRelativeImportExtensions` in `tsconfig.json` is for the Vercel build, which compiles traced `.ts` files to `.js`. Do not remove it, and do not strip the `.ts` extensions from relative imports.

## Configure the site

The quickest way to build this setting is `npm run setup`: it asks for each site, checks every answer with the server's own rules, and prints the value. `npm run setup -- --check '<value>'` (or `--check -` to read it from standard input) checks a value you already have and shows what each site resolves to. Neither saves or sends anything.

Set `DOORMAN_SITES` to a JSON array with one object per site. The fields are `SiteConfig` in [`src/sites.ts`](src/sites.ts). Only `id`, `domain`, `website` and `name` are required:

```json
[
  {
    "id": "acme",
    "domain": "agent.acme.com",
    "website": "https://www.acme.com/",
    "name": "Acme",
    "origins": ["https://www.acme.com", "https://acme.com"],
    "instructions": "Answer for Acme, warmly, in a few sentences.",
    "text": { "greeting": "Hi! Ask me anything about Acme." }
  }
]
```

- `id` keeps the site's rows apart: `a-z`, `0-9` and `-` only. Keep it the same once the site is live, or its conversations and pages stay under the old id.
- `domain` is the agent host, with no scheme or path.
- `main_domain` is optional: the site's own host, when the site publishes its own `/.well-known/poppy.json` that points at this server (see [poppy.json](#poppyjson)). Leave it out on Wix and other hosts that serve their own file.
- `website` is the origin the crawler reads, with a trailing slash. It must use `https://`, like `origins` and `ai.base_url`; `http://` is accepted only with `DOORMAN_ALLOW_PRIVATE=1`, for a local run.
- `origins` are the exact `Origin` values allowed to call `/v1/*` (scheme and host, no path, no trailing slash). The default is the origin of `website` alone.
- Brand voice: `instructions`, `assistant_name`, `description`, `text.title`, `text.greeting`. Leave `instructions` out for the default voice: a short, friendly assistant that answers only from the pages it was given.
- `position` is optional: where this site's chat button sits, one of the five values under [Embed](#embed). Leave it out to use `DOORMAN_POSITION`, which every site without its own value shares.
- `invite` is optional and off by default: `{ "enabled": true, "text": "…", "delay": 5 }` shows `text` (one line, up to 160 characters) in a bubble next to the chat button `delay` seconds (0 to 120, default 5) after a visitor arrives, once per visit in that browser tab. A tap opens the chat and its × hides it. It never shows while the chat is open. Without `text` it says "Hi! Questions about *name*? I can help." The bubble is drawn by the widget, so it shows only once `public/assets/widget.js` has the invite (it comes from the WordPress plugin through the widget sync); an older widget ignores the setting.
- `ai`, `limits`, `text` and `deepgram` take only the fields you change. The rest keep the defaults in `src/sites.ts` (xAI `grok-4.7`, xAI voice `eve`, key in `XAI_API_KEY`, 500 replies a day).
- Voice provider: omit `voice_provider`, or set it to `xai`, and voice stays on xAI. Set it to `openai`, `gemini`, `deepgram` or `vapi` to use that provider for calls. `DOORMAN_VOICE_PROVIDER` is the deployment default when a site omits the field. A site's own value wins. Chat stays on `ai.base_url`, `ai.model`, and `ai.api_key_env` either way, so Deepgram voice can sit next to xAI, OpenAI, or any other compatible chat host.

A host that is not a site's `domain` and not in `DOORMAN_ALIASES` gets HTTP 404. A call whose `Origin` is not in `origins` gets HTTP 403.

### Prompt caching

Each chat request starts with the same instructions: the rules, the site's `instructions`, and the site information, byte for byte, so the provider can bill that start at its cached rate. What changes per conversation (which personal agent, the user's locale) comes after the site information, and on xAI and OpenAI the pages found for the latest question go in a system message after it. Long histories are cut in steps rather than one message at a time: website chat keeps up to 16 messages and moves its start by 6, personal agents keep up to 30 and move by 10. On xAI each conversation also sends `x-grok-conv-id`, so its requests reach the same cache: `web-` and an HMAC of the widget's random chat id (keyed with `VISITOR_SALT`) for website chat, `pap-` and a hash of the root conversation id for personal agents. Neither is anything the visitor typed. Voice is one long session and needs none of this.

### Voice providers

Voice is off when `voice` is false, or when that provider's key is missing. The widget then has no microphone button.

Text chat always uses `ai.base_url`, `ai.model`, and `ai.api_key_env`, whatever the voice provider. The example names `XAI_API_KEY` and `https://api.x.ai/v1`. To use OpenAI, Gemini, or another compatible host for chat, set those three fields and put that host's key in the variable `ai.api_key_env` names. `DOORMAN_AI_BASE_URL` replaces `ai.base_url` for a local chat stand-in, and for xAI voice. It leaves the other voice providers alone.

xAI, OpenAI and Gemini are speech-to-speech: one model hears and speaks, and takes text typed during the call. Each uses `ai.voice_model` and `ai.voice_name`, which default per provider (below). Its key comes from the variable `ai.voice_key_env` names, when a site sets it, even with chat on the same provider. Otherwise it is the chat key when chat is on the same provider (same API host), and `XAI_API_KEY`, `OPENAI_API_KEY` or `GEMINI_API_KEY` when it isn't. The key never reaches the browser. These three providers and Deepgram get the same instructions and tools (`search_site`, and `capture_lead` unless lead capture is off); the widget adds `end_call` and `show_on_page`. A call started after some typing is told what was typed (on Deepgram, only when that fits in its 25,000-character prompt), and the call's lines join the chat history when it ends. Lines the visitor said aloud are marked as spoken: they inform later replies, but an email or order number in them doesn't count as typed for lead capture or order lookup. Limits are the same for every provider: 4 sessions per 10 minutes per visitor, `limits.daily_voice` per day (default 40), and `limits.voice_minutes` per call (default 5).

**xAI (default).** Defaults `grok-voice-latest` and `eve`. `POST /v1/voice/session` calls `https://api.x.ai/v1/realtime/client_secrets` (the chat address when chat is on xAI) and returns `provider: "xai"`, a short-lived token, and the realtime session. The widget opens `wss://api.x.ai/v1/realtime` with the `xai-client-secret.` subprotocol.

**OpenAI.** Defaults `gpt-realtime-2.1` and `marin` (also `gpt-realtime-2.1-mini`, `gpt-realtime-1.5`; voices `cedar`, `alloy`, `ash`, `ballad`, `coral`, `echo`, `sage`, `shimmer`, `verse`). The session endpoint calls `POST https://api.openai.com/v1/realtime/client_secrets` with the whole session (model, voice, instructions, tools, `gpt-transcribe` for what the visitor says, server VAD) and a 120 second expiry, and returns `provider: "openai"`, the client secret, and the session without its model. The widget connects over WebRTC, as OpenAI recommends for browsers: it posts its SDP offer to `https://api.openai.com/v1/realtime/calls` with the secret as a bearer token, sends the session on the `oai-events` data channel, and plays the answer's audio track.

**Gemini.** Defaults `gemini-3.8-live` and `Kore` (also `gemini-3.8-live-extended-thinking`; any of Gemini's 30 prebuilt voices). The session endpoint calls `POST https://generativelanguage.googleapis.com/v1beta/auth_tokens` (`x-goog-api-key`) for a token with `uses: 1` that must start its session within a minute and expires a minute after the call's limit. It returns `provider: "gemini"`, the `BidiGenerateContentConstrained` socket address with that token as `access_token`, a `setup` (model, audio responses, the voice, transcripts both ways), and the instructions and tools. The token is not locked to a setup, because the widget adds its own tools before it sends the setup. The widget sends 16 kHz PCM and plays Gemini's 24 kHz answers. Gemini ends an audio session after 15 minutes.

Deploy this server before any site's `voice_provider`, or `DOORMAN_VOICE_PROVIDER`, names `openai` or `gemini`. An older server refuses those values when it reads `DOORMAN_SITES`, which stops every site, so remove them before rolling back to one. A visitor whose page still runs an older widget can't use OpenAI or Gemini voice until the page reloads.

**Vapi browser calls.** Put a private `VAPI_API_KEY` in the host environment. Set `voice_provider` to `vapi` on one site, or set `DOORMAN_VOICE_PROVIDER=vapi` for sites without an explicit choice. Keep existing chat settings. Remove old provider-specific voice fields or replace them. To use a site-specific key, name its environment variable in `ai.voice_key_env`. A missing key disables voice.

Merge these fields into the site configuration. The `ai` section here shows only the fields to change.

```json
{
  "voice_provider": "vapi",
  "ai": { "voice_model": "gpt-5.4-mini", "voice_name": "Clara" }
}
```

For a new setup explicitly choose `gpt-5.4-mini` (recommended), `claude-haiku-5-5`, `claude-sonnet-5-5`, `gemini-3.5-flash` or `grok-4.3`. Availability depends on your Vapi account. Pair it with Clara (default), Elliot, Emma, Godfrey, Kai, Layla, Naina, Neil, Nico, Sagar, Savannah or Sid. The server creates a temporary assistant for each [WebSocket call](https://docs.vapi.ai/calls/websocket-transport). The browser gets a call-specific address. Treat that address as private. No phone number or saved assistant is required.

OpenAI retires `gpt-4.1-mini` and `gpt-4o-mini` on January 14, 2027, so Vapi calls can't use them after that date ([Vapi's notice](https://docs.vapi.ai/migrating-from-gpt-4-1#gpt-41-deprecation)). For existing configurations that omit the model (including environment-only Vapi), Doorman keeps the previous implicit `gpt-4.1-mini` selection through the cutoff, just like an explicit pin. Doorman keeps saved IDs visible but uses `gpt-5.4-mini` at that date if the site allows it. If you set `ai.voice_models`, include the replacement or choose a different supported model explicitly. Test the replacement privately with your Vapi account and check its pricing before the deadline. Read-only or self-hosted operators can change `ai.voice_model` in deployment config. The owner console shows warnings for published and draft settings. Unmanaged installs see deduplicated warnings in the private daily maintenance report when it runs. The replacement does not change your saved configuration, Vapi key, or voice, and Doorman does not retry failed call creation.

Deploy this server before any site's `voice_provider`, `DOORMAN_VOICE_PROVIDER` or published console setting names `vapi`. Before rolling back to an older server, switch every such site back to another voice provider and publish that: an older server refuses `vapi` in `DOORMAN_SITES`, which stops every site, and treats a published Vapi choice as invalid, so voice falls back to the deployment provider or stops, and it rejects later console publishes until the voice choice is fixed. Each Vapi call is created with `maxDurationSeconds` set from `limits.voice_minutes`. If the visitor leaves before the call's socket opens, the widget still connects once to hang it up. A call whose creation response never reached the server has no such hang-up, so it relies on Vapi enforcing that limit.

Vapi uses Deepgram Nova-3 for speech recognition and a [Vapi V2 voice](https://docs.vapi.ai/providers/voice/vapi-voices) for speech output. Vapi and the selected providers process the greeting, instructions, site overview, audio, typed turns and replies as needed. Calls start fresh. Earlier chat is excluded. This integration does not attach live search, bookings, lead capture or other actions. The widget can show the transcript in the current tab. It excludes Vapi lines from later text requests. Doorman requests no recording, transcript artifact, full message history or call logging. Call metadata and other provider records may remain. Review your Vapi account settings, connected providers, costs and retention before enabling calls.

**Deepgram.** Set `voice_provider` to `deepgram` and put the key in `DEEPGRAM_API_KEY`. Do not put the key in `DOORMAN_SITES`. The session endpoint exchanges it at `POST https://api.deepgram.com/v1/auth/grant` (`Authorization: Token …`) for a JWT of about 30 seconds with `usage::write` for `/agent`. The response tells the widget to open the Voice Agent socket with subprotocols `bearer` and that token. The socket stays open after the token expires. The browser is given the Settings message and nothing else: no key, no grant URL, no model credentials.

Defaults, in `src/sites.ts` and overridable per site or with the environment variables below:

| Setting | Default | Site field | Environment |
| --- | --- | --- | --- |
| Voice | `aura-2-thalia-en` (Aura, speak version `v1`) | `deepgram.voice` | `DEEPGRAM_VOICE` |
| Speech-to-text | `nova-3` | `deepgram.listen_model` | `DEEPGRAM_LISTEN_MODEL` |
| Think provider | `open_ai` (a Deepgram-managed model, so no second key) | `deepgram.think_provider` | `DEEPGRAM_THINK_PROVIDER` |
| Think model | `gpt-6-luna` | `deepgram.think_model` | `DEEPGRAM_THINK_MODEL` |
| WebSocket | `wss://agent.deepgram.com/v1/agent/converse` | `deepgram.endpoint` | `DEEPGRAM_ENDPOINT` |

OpenAI shuts down `gpt-4o-mini`, `gpt-4.1-mini`, `gpt-4o` and `gpt-4.1` on January 14, 2027. From that UTC date, a site still set to one of them with `think_provider` `open_ai` sends `gpt-6-luna`, OpenAI's named replacement, which Deepgram also manages. The saved setting stays as it is; set `deepgram.think_model` to choose another model. Test a call with the new model before then.

A site field wins over the environment variable. Think providers are the managed ones: `deepgram`, `open_ai`, `anthropic`, `google`, `groq`, `nvidia`. `aws_bedrock` is rejected because it would put cloud credentials in the browser.

The socket URL has to be `wss://` with a path and no user, password, query, or fragment. Regional Voice Agent URLs are `wss://api.us.deepgram.com/v1/agent/converse`, and the same for `eu`, `au`, and `in`. A token for those hosts is minted on that same host. Any other socket, including a proxy you run, still mints the token on `api.deepgram.com`, so the key is not sent to that proxy.

Audio is 16-bit PCM at 24 kHz, which is what the widget records and plays. The agent greets with `text.greeting` and can call `search_site` and, unless lead capture is off, `capture_lead`. xAI receives the full voice instructions. Deepgram receives the first 25,000 characters of those instructions and the first 2,000 characters of the greeting. A long site overview or a long `instructions` value can be cut on Deepgram and still be sent in full on xAI, so check the length if the spoken answers leave out later pages. The widget sends `KeepAlive` when no microphone audio has gone out for 5 seconds, including if the microphone stalls, stops playback on `UserStartedSpeaking`, and answers `FunctionCallRequest` with `FunctionCallResponse`. A `FunctionCallCancelled` gets no answer.

```json
{
  "id": "acme",
  "domain": "agent.acme.com",
  "website": "https://www.acme.com/",
  "name": "Acme",
  "voice_provider": "deepgram",
  "deepgram": { "endpoint": "wss://api.eu.deepgram.com/v1/agent/converse" }
}
```

## Lead capture

Lead capture is on unless a site sets `"leads": { "enabled": false }`, which a site with order lookup must do. Chat and every voice provider (xAI, OpenAI, Gemini, and Deepgram) share the instruction: if the site's pages don't answer, or the visitor wants pricing, a demo, a custom request, a booking, a callback, or other help a person should handle, the assistant asks for an email, then calls `capture_lead`. It does not invent an email. In chat, the server also refuses an address that never appears in the visitor's own messages.

Each lead is stored for that site: email, optional name and phone, a short summary, the page URL when it is one of the site's `origins` (query and fragment dropped), the channel (`chat` or `voice`), and the time. The daily tidy does not delete leads unless the site is managed by the console and has published a resolved-lead interval, and then only resolved leads past that interval (see [Resolved-lead expiry](#resolved-lead-expiry)).

Delivery is optional and best-effort. A site with no inbox and no webhook still saves the lead, and the visitor is told it was saved rather than sent.

- **Email.** Set `RESEND_API_KEY` and `DOORMAN_LEAD_FROM` (an address on a domain verified in Resend). The inbox is `leads.owner_email` on the site, or `DOORMAN_LEAD_EMAIL` when the site leaves that out. The message is plain text plus escaped HTML. Newlines in the subject and addresses are stripped so a value cannot add headers.
- **Webhook.** Set `leads.webhook_url` on the site, or `DOORMAN_LEAD_WEBHOOK_URL` for the whole deployment. The site value wins. The URL must be public `https://` with no username or password. The server resolves the host and refuses loopback, private, and link-local addresses, and it does not follow redirects. `http://` is accepted only with `DOORMAN_ALLOW_PRIVATE=1`, for a local run.
- **Signing.** Set `leads.webhook_secret_env` to the name of an environment variable (for example `ACME_LEAD_SECRET`), or set `DOORMAN_LEAD_WEBHOOK_SECRET` when the site names no variable. The POST then includes `X-Doorman-Timestamp` (unix seconds) and `X-Doorman-Signature: sha256=<hex>`, the HMAC-SHA256 of `timestamp + "." + raw JSON body`. Check the timestamp is recent, then compare the signature with the raw body you received.

A delivery failure is logged on the server without the secret or the API key. The lead stays stored, and the visitor is told it was saved, not sent. Nothing returned to the browser includes the owner address, the webhook URL, or a secret.

Five captures per 10 minutes and twenty per day, per visitor, plus twenty per day for the same email address. The widget shows a short confirmation when a request was sent, and a different line when it was only saved.

```json
{
  "id": "acme",
  "domain": "agent.acme.com",
  "website": "https://www.acme.com/",
  "name": "Acme",
  "leads": {
    "owner_email": "hello@acme.com",
    "webhook_url": "https://hooks.acme.com/doorman",
    "webhook_secret_env": "ACME_LEAD_SECRET"
  }
}
```

If `DOORMAN_SITES` is not valid, the server does not start: the error names the site and the field. A one-line JSON value is easiest to paste into the Vercel dashboard (Project, Settings, Environment Variables), as the value itself with no quotes around it. Keys stay in their own variables; never put a key in `DOORMAN_SITES`. Redeploy after you change it.

<a id="crawl"></a>The crawler reads the sitemaps that `{website}/robots.txt` lists on the site's own host (up to five distinct addresses), combined. Sitemaps it lists on other sites are ignored. When none of them loads, it tries `/sitemap.xml`, `/sitemap_index.xml` and `/wp-sitemap.xml`, in that order, so WordPress core's sitemap and Yoast's are found. Sitemaps and pages follow up to three redirects that stay on the site (with or without `www.`); a redirect to another site is refused. On an https site, on-site `http://` addresses are read as `https://`. A sitemap index is followed one level, up to 20 child sitemaps, and at most 150 page URLs. Child sitemaps for attachments, authors, categories, tags and post formats are skipped, since those archive pages repeat the posts. If no sitemap loads, the only page read is the `website` URL. It does not fetch `llms.txt`. Page text comes from the HTML (title, meta description, and the visible body), capped at 30,000 characters. Matching is keyword search.

```sh
npm run migrate
npm run crawl -- example
```

Output looks like `example: 12 pages read`. A page that leaves the sitemap is deleted, but only after a complete read: if `robots.txt` cannot be read (a 429, a 5xx or no answer), lists more than five distinct on-site sitemaps, or a listed sitemap or child sitemap fails to load, nothing is deleted on that run. A fetch that fails is kept, and if no current page could be read, nothing is deleted.

## Order lookup

Off unless a site sets `orders`. When it is on, website chat can look up one order for a visitor who gives the order number and the email used on the order. Voice and personal agents don't get the tool. A site with order lookup must turn lead capture off with `"leads": { "enabled": false }`, or the server does not start, so an email typed to find an order is never also taken as a request to be contacted.

The server never calls a shop platform itself. It POSTs `{"site_id", "order_number", "email"}` to the site's order service at `orders.url`, signed like a lead webhook: `X-Doorman-Timestamp` and `X-Doorman-Signature: sha256=<hex>`, the HMAC-SHA256 of `timestamp + "." + raw JSON body`, keyed with the secret in the environment variable `orders.secret_env`. The secret is required. `order_number` is always a non-empty string, sent the way the visitor typed it with one leading `#` taken off (so `#1001` arrives as `1001` and `##1001` as `#1001`), and the server only sends a number and an email that the visitor typed in the chat. Match order names case-insensitively, and treat `1001` and `#1001` as the same order. The service answers `{"found": true, "order": {...}}` only when the number and the email match, and `{"found": false}` otherwise. The fields the assistant may repeat are `order_number`, `status`, `date`, `items`, `total` and `shipping`, each a string, and `tracking`, a list of strings; anything else, and any field of another type, is dropped. A miss and a wrong email read the same to the visitor. A full answer looks like this:

```json
{
  "found": true,
  "order": {
    "order_number": "#1001",
    "status": "Paid, Fulfilled",
    "date": "2026-12-01",
    "items": "2 × Blue scarf, 1 × Hat",
    "total": "49.00 EUR",
    "shipping": "Standard",
    "tracking": ["UPS 1Z999 https://ups.example/track/1Z999"]
  }
}
```

The order number and the email must both appear, whole, in the visitor's own messages: `1001` is refused when the visitor typed `ACME-1001`, and `a@example.com` is refused when they typed `ada@example.com`. The number may use any visible ASCII character except `"` and `\`, up to 32 characters (a leading `#` is dropped), so store prefixes and suffixes such as `ACME-1001` or `1001#` work. Each visitor gets 8 lookups per 10 minutes. Any service that follows this contract works, whatever the shop platform.

The order summary goes to the site's AI provider along with the rest of the chat, so the assistant can phrase the answer. Keep the service's answer to the fields above.

```json
{
  "id": "acme",
  "domain": "agent.acme.com",
  "website": "https://www.acme.com/",
  "name": "Acme",
  "leads": { "enabled": false },
  "orders": { "url": "https://orders.acme.com/api/orders", "secret_env": "ACME_ORDERS_SECRET" }
}
```

## Deploy on Vercel

Use a new Vercel project for this doorman only. Framework **Other**. Root directory unchanged. Vercel Hobby is enough. `vercel.json` already sets the install command, the typecheck build, and `outputDirectory` to `public`.

Give the project its **own** Neon or other Postgres database, connected only to this project. A Vercel team has one Neon install. Add a new database on that install. Do not point this project at a database another app already uses. Prefer the pooled connection string. Neon can set `DATABASE_URL` when the database is connected only to this project.

Production environment variables (set in the dashboard under Settings, Environment Variables, or with `npx vercel env add`, never committed). `npm run setup` prints `DOORMAN_SITES`, `DOORMAN_ALIASES` and a new `VISITOR_SALT`; [docs/setup.md](docs/setup.md) walks through every step.

| Name | Purpose |
| --- | --- |
| `DOORMAN_SITES` | JSON list of the sites this deployment answers for. See [Configure the site](#configure-the-site). |
| `DATABASE_URL` | Postgres URL for this project only. `POSTGRES_URL` is the fallback. |
| `XAI_API_KEY` | Provider key named by `ai.api_key_env` (default `XAI_API_KEY`). Chat uses it. xAI voice uses it too. |
| `OPENAI_API_KEY` | Only when `voice_provider` is `openai` and chat is not on OpenAI (or set `ai.voice_key_env`). The browser never receives it. |
| `GEMINI_API_KEY` | Only when `voice_provider` is `gemini` and chat is not on Gemini (or set `ai.voice_key_env`). The browser never receives it. |
| `DEEPGRAM_API_KEY` | Deepgram key, only when voice uses Deepgram. The browser never receives it. Chat does not use it. Omitting it while the provider is `deepgram` turns voice off. It does not fall back to xAI. |
| `DOORMAN_VOICE_PROVIDER` | Optional. `xai` (default), `openai`, `gemini` or `deepgram`, for sites that don't set `voice_provider`. |
| `DEEPGRAM_VOICE` | Optional Aura model when the site omits `deepgram.voice`. Default `aura-2-thalia-en`. |
| `DEEPGRAM_LISTEN_MODEL` | Optional speech-to-text model when the site omits `deepgram.listen_model`. Default `nova-3`. |
| `DEEPGRAM_THINK_PROVIDER` | Optional managed think provider when the site omits `deepgram.think_provider`. Default `open_ai`. |
| `DEEPGRAM_THINK_MODEL` | Optional think model when the site omits `deepgram.think_model`. Default `gpt-6-luna`. |
| `DEEPGRAM_ENDPOINT` | Optional Voice Agent WebSocket when the site omits `deepgram.endpoint`. Default `wss://agent.deepgram.com/v1/agent/converse`. |
| `VISITOR_SALT` | Long random secret. `openssl rand -hex 32`. |
| `DOORMAN_ALIASES` | JSON of extra hosts to site id. Include the `*.vercel.app` host, for example `{"doorman-server.vercel.app":"example"}`. Use the real project host. |
| `DOORMAN_POSITION` | One of the five positions below. Default `bottom-right`. The deployment default for every site that has no `position` of its own. |

Do not set `DOORMAN_ALLOW_PRIVATE` on Vercel.

```sh
npx vercel link
npx vercel deploy --prod
```

Redeploy after environment changes when the new process must see them.

Another host works only if it runs Node.js 22.18 or newer, serves HTTPS, sets the same variables, and can run `npm run maintain` once a day, for example from cron at 10:17 UTC, with the same variables as the server, `DOORMAN_DOMAIN` included. That job recrawls the sites, expires resolved leads, closes and deletes old conversations and sweeps the caches. `npm run crawl` only rereads pages. There is no Dockerfile. `npm run dev` is the Node server.

## Agent subdomain and DNS

Add the agent hostname on the Vercel project **first**. Copy the DNS target the project shows. Only then create the DNS record.

For a subdomain, that record is a CNAME to the target Vercel shows. Wait until the project says the configuration is valid and the certificate is issued. A CNAME created while the domain is missing on the project fails TLS.

Dashboard: Project, Settings, Domains, add `agent.example.com`. Or, after `vercel link`:

```sh
npx vercel domains add agent.example.com PROJECT
```

`PROJECT` is the name from `npx vercel project ls`. That connects a hostname you already own. It does not buy a domain.

## Embed

On every page, at the end of `<body>`:

```html
<script src="https://agent.example.com/embed.js" defer></script>
```

`embed.js` is sent with `Cache-Control: public, max-age=0, must-revalidate`. It sets `window.DoormanAi` and loads `/assets/widget.js` and `/assets/mic-worklet.js` with `?v=` set to a 12-character hash of that file (or a short git SHA, or the package version, if the file cannot be read). Versioned asset URLs are cached for a year. Unversioned `/assets/*` responses are cached for an hour.

`data-position` on the script tag overrides the site's `position` and `DOORMAN_POSITION` when it is one of these five values. Anything else is treated as `bottom-right`.

| Value | Place |
| --- | --- |
| `bottom-right` | 20px from the right and the bottom (default) |
| `bottom-left` | 20px from the left and the bottom |
| `bottom-center` | centered along the bottom |
| `middle-right` | 20px from the right, vertically centered |
| `middle-left` | 20px from the left, vertically centered |

On viewports 520px wide or narrower, `middle-right` and `middle-left` drop to the bottom so the button stays on screen.

```html
<script src="https://agent.example.com/embed.js" data-position="bottom-left" defer></script>
```

The widget only calls back from origins listed in `origins`.

## poppy.json

Personal agents talk to this host with [poppy-client](https://github.com/drmn-ai/poppy-client). The agent host generates its own document at `https://agent.example.com/.well-known/poppy.json`. Do not hand-write that one. `organization.domain` is the agent host. `endpoint` is `https://agent.example.com/v1/conversations`. `auth` is `{ "disabled": true }`. If `agents` is false in the site config, that URL returns 404. `logo_uri` is included only when the site config sets an https URL. The response is cached for 5 minutes and allows any origin.

```json
{
  "protocol_version": "1.0",
  "organization": {
    "name": "Example",
    "domain": "agent.example.com"
  },
  "auth": { "disabled": true },
  "agent": {
    "protocols": [
      {
        "type": "poppy",
        "endpoint": "https://agent.example.com/v1/conversations",
        "description": "Questions about Example. It gives information only and cannot book, sign up, or change anything."
      }
    ]
  }
}
```

On the main site, publish a document at `/.well-known/poppy.json` only when you control that path. `organization.domain` there is the host that serves the file. `endpoint` still points at the agent host. Set `main_domain` on the site to that host (for example `"main_domain": "www.example.com"`). A personal agent that read the main site's file signs its requests for `https://www.example.com`, as PAP 1.0 asks when a company has no issuer, and the server accepts that audience only for hosts named in `domain` or `main_domain`. Without `main_domain`, those requests get `invalid_session` (`aud must be https://agent.example.com`). If the site host already serves that path, leave the existing file. Do not add a cross-host redirect. Since 16 October 2026 a cross-host redirect of this document describes the target host, not the site the visitor typed.

Personal Agent routes on the agent host:

- `POST /v1/conversations`
- `POST /v1/conversations/:id/messages`
- `GET /v1/conversations/:id/events`
- `POST /v1/conversations/:id/handoff`
- `POST /v1/conversations/:id/handoff/cancel`
- `POST /v1/conversations/:id/close`

Unknown ids return 404 `conversation_not_found`. Other methods on the collection return 405.

`GET /` returns plain text: `Doorman.ai answers here for Example.`

## Rate limiting

The app's own caps are per site, set by `limits` in `DOORMAN_SITES` (defaults in `src/sites.ts`) and in `src/app.ts`:

- Chat: 20 messages per 5 minutes per visitor, then HTTP 429 with `{"message":"You're sending messages quickly. Please wait a few minutes."}`.
- Voice, for every provider: 4 sessions per 10 minutes per visitor and 40 sessions per day; one more session request gets HTTP 429. Each call lasts 5 minutes at most: the widget ends it then.
- Search: 40 requests per 10 minutes per visitor, then HTTP 429 with `{"message":"Too many searches."}`. `/v1/search` only answers when `voice` is true.
- Lead capture: 5 requests per 10 minutes and 20 per day per visitor, and 20 per day for the same email address. A burst over the limit is HTTP 429. The lead is not stored.
- Replies: 500 per day across chat and personal agents. Past that, the HTTP status is still 200 and the reply is `The assistant has answered as many questions as it can today. Please try again tomorrow, or use the contact page.`
- Personal agents: 300 requests per minute.

A visitor bucket is an HMAC of the IP with `VISITOR_SALT`. The IP is not stored.

Put a Vercel Firewall rule on this project as well. It is not a file in this repo. Recommended rule: **30 requests per minute per IP**, path prefix `/v1`, exceeded action HTTP 429. `/embed.js`, `/.well-known/poppy.json`, and `/assets/*` stay outside the rule.

```sh
npx vercel firewall rules add "Doorman /v1 per IP" \
  --condition '{"type":"path","op":"pre","value":"/v1"}' \
  --action rate_limit \
  --rate-limit-window 60 \
  --rate-limit-requests 30 \
  --rate-limit-keys ip \
  --rate-limit-action rate_limit \
  --yes
npx vercel firewall diff
npx vercel firewall publish --yes
```

Counters are per Vercel region, so the worldwide total can be higher than 30. If the plan cannot add the rule, keep the in-app caps.

## Verify

Replace the hosts.

```sh
curl -sI https://agent.example.com/embed.js
curl -sI https://agent.example.com/.well-known/poppy.json
curl -sI https://www.example.com/.well-known/poppy.json
curl -s https://agent.example.com/v1/chat \
  -H 'Origin: https://www.example.com' \
  -H 'Content-Type: application/json' \
  -d '{"messages":[{"role":"user","content":"What do you offer?"}]}'
```

Expect:

- `embed.js`: HTTP 200, `content-type` contains `javascript`, `cache-control` contains `must-revalidate`.
- Agent `poppy.json`: HTTP 200, `protocol_version` `1.0`, `organization.domain` is the agent host, `endpoint` is `https://agent.example.com/v1/conversations`.
- Main-site `poppy.json`: HTTP 200 when you published that file. Skip the check when you left an existing file in place.
- Chat: HTTP 200 and a JSON `reply` string. The first reply can be the unavailable sentence if the crawl has not finished or the key is missing. A 403 means `Origin` is not in `origins`.

**Showing things on the page.** The widget sends `page_actions`, a list of `{ "id", "label" }` for the sections, tabs, links to the site's other pages, and links in the site's menus to other https websites that it found on the visitor's page (40 at most). The chat model then gets a `show_on_page` tool with those ids. When it uses one, the reply carries `"actions": [{ "type": "show", "target": "/docs/wix" }]` and the widget scrolls there, switches the tab, or shows the link. During a voice call the widget adds the same tool to the session itself. How a site names its own targets is in the plugin's `docs/show-on-page.md`.

Do not call `/v1/voice/session` in a loop, and do not print a voice token. An xAI or OpenAI voice token lasts about 120 seconds. A Gemini token starts one session within a minute. A Deepgram token lasts about 30 seconds and is only for opening the socket; the call keeps going after it expires.

### Optional hosted console

The server can expose site settings and aggregate activity to a trusted server-side console. This is disabled by default. Set `DOORMAN_CONTROL_HOSTS` to the comma-separated list of managed agent domains, with the management host first. Set `DOORMAN_CONTROL_KEY` to a dedicated random secret of at least 32 bytes on the server and the trusted console. Never put this value in a client bundle, embed code or a URL.

The console calls `GET /v1/console?site=<agent-domain>` on the first managed host over HTTPS with a Bearer credential. The response includes site copy, instructions, channel switches, usage caps and aggregate activity. Only allow trusted operators to access this information. It excludes provider credentials, lead contact information and conversation bodies.

Writes require `DOORMAN_PUBLISH=enabled`. A JSON POST containing the current `revision` and a `changes` object applies validated fields to one site. A stale revision returns 409. Settings are stored separately in Postgres. Restoring a field to its deployment value removes the override. Updated settings propagate to running instances in about ten seconds. Agent discovery documents can be cached for five minutes. Disabling publishing keeps existing overrides. Removing a site from management reverts that site to its environment configuration.

The Models page lists xAI, OpenAI and Google Gemini for chat and voice, plus Anthropic Claude and Meta Muse for chat and personal agents and Deepgram for voice. A custom OpenAI-compatible chat endpoint appears when defined on the site. The settings snapshot includes preset IDs and key availability. It never includes a provider secret. A configured key indicates presence only. Check your provider's account access and charges before testing.

#### Optional site keys in Admin

For a write-enabled console, set `DOORMAN_KEYS_MASTER` once on the server to a unique, random 32-byte value encoded as 64 hex characters. Use a production-only secret, separate from the console credential. Keep it stable and separate from database backups. Losing it or changing it without migrating saved keys makes those keys unreadable. Without this setting the server uses its normal deployment credentials and disables key management.

In Models, choose a built-in provider, add the key, and test the connection. Chat sends a short fixed prompt. Voice requests a temporary token and discards it without connecting audio. Admin passes the entered key to the server for the test and again if you save. A successful test is valid for five minutes. Saving encrypts the key in Postgres with AES-256-GCM bound to the site, provider and key record. It does not publish anything. The site can save up to four keys per provider for rotation. A key can serve chat and voice independently. To switch back, choose the deployment key or reset that channel, then publish.

The protected `POST /v1/console/keys` endpoint supports `test`, `save` and `remove`. Only opaque references go into `chat_key` and `voice_key` in drafts and published settings. An empty reference uses the deployment credential. Remove unused keys separately from discarding a draft. Removing a saved key does not revoke it with the provider or erase backups. Keep request bodies out of logs. Never forward a custom URL with credentials.

Alternatively, enable providers at deployment level by setting `XAI_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY` or `DEEPGRAM_API_KEY` and restarting or redeploying the server. The standard variables are shared across managed sites on this deployment. Existing site-specific key bindings still apply to the site's own deployment providers. Adding a key does not switch a site. Draft tests send the test messages and relevant site context to the selected chat provider. Publishing changes where new messages or calls are processed.

Send a matching `chat_provider` and `model`, or `voice_provider`, `voice_model` and `voice_name`, from the snapshot's `providers` lists. Chat and voice can use different providers. Deepgram's model selector controls speech recognition. Its reasoning service and endpoint stay in the deployment.

The site’s `DOORMAN_SITES` configuration remains the default. To limit a site to the original provider for either channel, define that channel's optional model list in the site's `ai` object. For example

```json
{
  "model": "grok-4.7",
  "models": ["grok-4.6", "grok-4.3"],
  "voice_model": "grok-voice-latest",
  "voice_models": ["grok-voice-3.0"]
}
```

The default model is always included. An empty list locks that model selector to the deployment default. Publishing the deployment defaults removes the corresponding overrides. Without a managed console, the choice lists have no effect.

Managed sites count successful website chat responses and voice session grants in daily UTC buckets from activation. Reporting also uses current limit counters, existing agent conversation and lead totals, and the latest page index. No new visitor identifiers or transcripts are collected.

### Anthropic Claude

For self-hosting, manual installs and Wix, put the Anthropic key in the server environment as `ANTHROPIC_API_KEY` and configure the site's `ai` object as follows.

```json
{"base_url":"https://api.anthropic.com/v1","api_key_env":"ANTHROPIC_API_KEY","model":"claude-haiku-5-5"}
```

Use this exact base URL. The server adds `/messages`, maps system instructions, tool calls and results to Anthropic's format and sends the key in `x-api-key`. Haiku 5.5 is the preset. Sonnet 5.5 and Opus 5.5 are available as `claude-sonnet-5-5` and `claude-opus-5-5`. In Admin select **Models → Anthropic Claude**, test the key, then save it to the draft. Chat, personal agents and Mystery shopper use your selected provider. Voice stays separate. Provider charges and model permissions apply.

### Meta Muse

Choose **Models → Chat & personal agents → Meta Muse**. Select a model, add a Meta Model API key, test the connection and save it to the draft. Check the result in Playground before publishing. The preset uses Spark 1.3. Spark 1.2 and 1.1, Ember 1.1 and 1.0, and Wonder 1.0 are also available. Model access and charges depend on your [Meta account](https://dev.meta.ai/docs/models). Meta receives the instructions, relevant content, tools and conversation for these requests. Voice uses its separate provider and key.

For manual installs and Wix, put `META_API_KEY` in the server environment. Set the site's `ai` fields in `DOORMAN_SITES` to `{"base_url":"https://api.meta.ai/v1","api_key_env":"META_API_KEY","model":"muse-spark-1.3"}`. Keep the key out of the configuration JSON and embed code. Existing model allowlists still apply.

### Compare models

Use **Playground → Compare models** with either site's published context or a draft. Pick a visitor, edit the goal and select two to four models. One shopper writes two questions in advance. The server runs each candidate in a separate conversation through isolated Playground previews. A personal agent is simulated. All customer tools are inert. The same reviewer evaluates each transcript without provider IDs, model labels or timing. Check the replies yourself before changing providers.

Quality awards 2 for clear, 1 for partial and 0 for missing on each of three criteria (answer, visitor confidence and next step). Average reply time spans site lookup and all provider requests for each of the two replies. Estimated answer cost counts reported prompt, cached prompt and output tokens for all successful completion requests. The total includes generating the two questions and one review per model. Each test uses 2 + 3 × the number of models in Playground steps. Tool calls, retries and provider-specific charges can change the bill. Missing prices or token data are marked unavailable.

Standard USD text rates in `src/cost.ts` use [Anthropic](https://platform.claude.com/docs/en/about-claude/pricing), [xAI](https://docs.grok.com/developers/models), [Meta](https://dev.meta.ai/docs/pricing-rate-limits), [OpenAI](https://developers.openai.com/api/docs/pricing) and [Gemini](https://aistudio.google.com/docs/pricing) list prices, with [Google Cloud global pricing](https://cloud.google.com/model-garden/pricing) as a reference for Argon. Provider bills can differ with service tiers, free credits, discounts and rate changes.

`POST /v1/console/compare` is owner-only. A start takes the same revision, mode and changes as a preview, with `profile`, `goal`, `shopperModel` and `models` (each has a provider, model and opaque key ref, empty for deployment). Only configured, allowed choices on that site work. Use the returned id for status or cancel. Test prompts, responses, timing, usage and feedback expire after 15 minutes in the site server cache. The browser remembers only the comparison id for reopening. Cancellation prevents subsequent steps. Ongoing requests may still be billed.

### Private Playground

The authenticated `POST /v1/console/voice?site=<agent-domain>` takes the same revision, mode and changes as a text preview. Set `action` to `sample` for a fixed text-to-speech greeting, `session` for a short-lived voice credential or `search` with `query` for public page matches. The browser connects directly to the voice provider. The test stops at two minutes or the site's shorter limit. Only public page search is offered. These routes do not save transcripts, create requests or increment visitor usage. Each site can start 8 calls and request 24 samples per five minutes, with daily limits of 40 and 120 respectively. Provider fees and retention rules apply.

The console can POST a text preview to `/v1/console/playground?site=<agent-domain>` with the same server credential. Use the current revision, a mode of `published` (empty changes) or `draft` (a validated changes object), a channel of `web` or `agent`, and alternating user and assistant messages ending with a user message. The scenario can be `normal`, `unavailable` or, for agents, `handoff`. An optional agentName identifies a simulated personal agent.

For a two-question mystery shop, POST `action: "shopper"` to `/v1/console/agent-test` with the same revision, mode and changes, a fictional public `goal`, a `profile` of `skeptic`, `budget`, `returning` or `comparing`, and optionally a permitted `shopperModel`. The first three profiles use website chat previews. The comparison profile uses signed discovery and messaging on published settings, and simulated agent context in draft. The visitor sees only the goal and exchange. After both answers, the reviewer compares them with up to ten relevant excerpts from the site’s indexed public pages. It cannot open links. The server resolves citations against those excerpts and returns each cited title, URL and excerpt in the finding’s `source` field. A null source means no passage was cited. The `indexedPages` count is zero when the review used only the conversation. The index can be incomplete or stale. Check `status` or `cancel` with the returned ID, current revision, published mode and empty changes. Test references expire after 15 minutes. A completed run uses five Playground steps. After a failed report with two complete replies, send `action: "review"` with the same ID, mode and original `shopperModel`. Use empty changes for published visits. For draft visits, include the original `chat_provider`, `chat_key` reference and `model` in `changes`. This uses one extra step, preserves the original evidence and expiration, and never repeats the conversation.

Normal previews use the chat provider selected for that preview and may incur costs. Use fictional test data. A separate per-site allowance limits model previews to 20 per five minutes and 300 per UTC day. The preview does not publish, capture leads, query orders, use visitor quotas, create conversations or record visitor analytics. It simulates the agent's message context without a live protocol session. The output lists any pages supplied to the model and any blocked actions.

### Visitor data and site-specific controls

Read the [data guide](https://drmn.ai/docs/data). A standalone installation can run without the console. The operator manages Postgres, the public page index, provider choice, logs and backups. The widget can restore recent chat from the same tab for 30 minutes. Standard website chat does not create a permanent transcript here. Your AI and voice providers process content. Leads persist until removed, or until a managed site's published resolved-lead interval passes after they are resolved. Run maintenance daily to close personal agent conversations idle for one day, remove conversations closed for 90 days, expire old sessions and sweep caches. Cleanup depends on successful maintenance. It cannot recall email, webhooks, third-party records, browser data or backups.

The ordinary console snapshot excludes visitor records. **Write-enabled console credentials also authorize individual record access.** Keep the key on trusted servers. POST JSON to `/v1/console/records?site=<agent-domain>` on the management host with the same bearer credential and `DOORMAN_PUBLISH=enabled`. Each body must include the matching `domain`, `kind` (`lead` or `conversation`) and one action.

- `list` returns up to 15 masked lead entries or conversation IDs and status. Send the last item's `{at,id}` as `cursor` for the next page. Optional lead filter `email` matches exactly, ignoring case.
- `inbox` requires `kind` set to `lead` and a `view` of `open`, `unsent`, `resolved` or `all`. It uses the same masked pagination as `list`. The `unsent` view is the subset of open leads with no confirmed delivery. The ordinary snapshot includes only counts in `usage.inbox`.
- `detail` with `kind` set to `lead` and a string `id` returns one lead’s contact information, summary, page and version.
- `resolve` and `reopen` require a lead ID and its integer `version`. Reload on HTTP 409. A status update increments the version without contacting the visitor or forwarding the lead. The migration adds `resolved_at` and `inbox_version`, both zero for existing leads.
- `export` requires a string `id` and returns one record with its site and kind. Agent exports include context and ordered events, excluding internal locks and session keys.
- `delete` requires a string `id` and an explicit `confirm` string in the form `<agent-domain>/<kind>/<id>`. It removes only that lead or one closed, idle conversation with its events and request tracking. Separate leads, child conversations, sessions and downstream copies remain. Never log request bodies or exports. No bulk operation is exposed.

#### Visitor agreement and rollback

When the owner publishes a required visitor notice, the widget sends the public `noticeVersion` as `notice_ack` with chat, voice-session and call-lead (`/v1/leads`) requests only after the visitor agrees. A missing or outdated version returns HTTP 409 with `error: "notice_required"`, the current `notice` and its `notice_version`. The current widget then shows that notice in place, puts an unsent chat message back in the box, and sends the new version once the visitor presses I agree, with no reload. A call keeps running while the notice shows, and a lead it tried to save waits for agreement. Older widgets show the `message`, which asks the visitor to reload. Agreement stays in that widget instance and creates no stored consent record. Calls already connected continue until they end.

Keep this check in every rollback build. Versions from before the visitor notice feature ignore the saved setting. If an older build is unavoidable, first publish chat and voice as off in the console for each affected managed site, because a published `chat` or `voice` override of true still applies after the deployment default changes. Then turn off chat and voice for affected sites at deployment level and verify both endpoints stay closed. Restore them only after testing a build that enforces the current notice. Keep the additive database columns. An older maintenance job does not expire resolved leads, so leads past a published interval stay stored while it runs. After restoring this build, run `npm run maintain` once, or wait for the next scheduled run, to delete them.

#### Resolved-lead expiry

Expiry is off unless the site owner publishes `resolved_days` of 30, 90, 180 or 365 for a managed site. The deployment value is always 0, so a site outside `DOORMAN_CONTROL_HOSTS`, or with no control key, never expires leads, even if an older saved setting is still stored. Turning publishing off with `DOORMAN_PUBLISH` keeps the published interval in force.

Once an interval is published, the next daily maintenance run permanently deletes every resolved lead of that site whose `resolved_at` is at least that many days old. Open leads are never expired, and reopening a lead stops its clock. A lead can be resolved without ever being delivered by email or webhook, and resolving it does not forward it. After deletion its detail and export are gone from the server; only copies already sent by email or webhook, and backups, remain. Export or forward anything you need before you resolve it. Restoring management reactivates any saved interval. To stop expiry for a site, publish `resolved_days` as 0 before removing it from management: a maintenance run already under way keeps the management list it started with until it ends. Each run reports the number deleted per site. A failure for one site does not stop the others or the rest of the cleanup. The Node job reports `expiry_error` for a failed expiry and exits with a nonzero status.

POST `/v1/console/refresh` with the target site and the standard published preview payload to refresh indexed public pages with no settings changes. Limited to once a minute per site. Like the daily run, it removes pages that left the sitemap only after a complete read in which at least one current page was read, and keeps them otherwise. The answer includes `indexed`, the number of pages indexed after the refresh.

### Optional WordPress profile library

The account service at app.drmn.ai uses authenticated POSTs to `/v1/console/wordpress` on the management host. Only the account service authenticates the GitHub user. It can approve a connection, count links and revoke all links for that ID. A plugin proves possession of a random credential to check, obtain four synthetic visitor profiles or disconnect. The database stores a digest, numeric GitHub ID, creation time and confirmation flag. Pending approvals expire after ten minutes and maintenance removes expired rows. Revoking the last link removes that account's data from the active links table. The library never needs a WordPress URL, site settings, messages, report or model key. Provider calls run on the WordPress installation.

### Optional Shopify access check

Managed sites can opt into the Admin permission check by setting `orders.provider` to `shopify` alongside their existing order service URL and secret reference. Install the matching Shopify service first and bind its `DOORMAN_SITE_ID` to this site's ID. Other order services and widget-only sites are unaffected.

Only an authenticated console POST to `/v1/console/shopify?site=<managed host>` with an empty JSON object starts a check. It requires no publish permission. A signed site ID and check type go to the configured order service. The result reports order and historical permissions only. An unavailable check says nothing about customer data approval or the storefront embed. Checks are limited to five per site per minute.
