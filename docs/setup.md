# Set up a Doorman.ai server

This guide takes you from a fresh copy of [doorman-server](https://github.com/drmn-ai/doorman-server) to a live assistant on your website, hosted on Vercel. It takes about 20 minutes, most of it waiting for DNS. The WordPress plugin is [wp-doorman-ai](https://github.com/drmn-ai/wp-doorman-ai), the Personal Agent client is [poppy-client](https://github.com/drmn-ai/poppy-client), and the install guides are at [drmn.ai/docs](https://drmn.ai/docs).

You will need:

- Node.js 22.18 or newer on your computer, to run the setup form.
- A Vercel account. The Hobby plan is enough.
- An xAI API key, from [console.x.ai](https://console.x.ai), for the default chat and for xAI voice. Chat can use another OpenAI-compatible host instead: set `ai.base_url`, `ai.model`, and `ai.api_key_env` on the site, and put that host's key in the variable you name.
- An OpenAI key ([platform.openai.com](https://platform.openai.com/api-keys)) or a Gemini key ([aistudio.google.com](https://aistudio.google.com/apikey)), only when voice uses OpenAI or Gemini and chat is on another provider.
- A private Vapi API key only if you opt into Vapi voice. The server starts a temporary web call for each conversation. Keep the key on the server.
- A Deepgram API key, from [deepgram.com](https://deepgram.com), only when voice uses Deepgram. Deepgram voice pairs with whatever chat provider you configured.
- A website with a `sitemap.xml`, and access to its DNS so you can add one subdomain.
- Access to edit the website's pages, to add one script tag.

The examples use a made-up coffee shop, Acme Coffee, at `https://acme-coffee.example/`. Use your own addresses.

## 1. Answer the setup form

The server reads the sites it answers for from one setting, `DOORMAN_SITES`. It's a line of JSON, which is easy to get wrong by hand, so the repository has a short form that writes it for you:

```sh
git clone https://github.com/drmn-ai/doorman-server
cd doorman-server
npm ci
npm run setup
```

It asks a few questions, checks each answer with the same rules the server uses at startup, and asks again when one can't be used. Press Enter to take the suggestion in brackets. Nothing is saved or sent anywhere: the settings are printed at the end for you to copy.

![npm run setup, answering for one site](images/setup-demo.gif)

| Question | What to give | Example |
| --- | --- | --- |
| Business name | The name visitors know. The assistant and personal agents use it. | `Acme Coffee` |
| Website address | The site the assistant reads and answers from. `https://` is added when you leave it out. | `acme-coffee.example` |
| Agent address | A subdomain of your site that will point at this server. It serves the widget and the Personal Agent Protocol. | `agent.acme-coffee.example` |
| Site id | A short name that keeps this site's data apart: `a-z`, `0-9` and `-`. Don't change it once the site is live, or its conversations stay under the old id. | `acme-coffee` |
| Widget allowed on | The addresses of the pages that may show the widget, scheme and host only. For `acme-coffee.example` or `www.acme-coffee.example`, the suggestion covers both; for another subdomain, such as `shop.acme-coffee.example`, it suggests that host alone. List every host where the widget appears, and only hosts you run: a page on any other host gets HTTP 403. | `https://acme-coffee.example https://www.acme-coffee.example` |
| Greeting | The first line visitors see. | `Hi! Ask me anything about Acme Coffee.` |
| Instructions | Optional, one line: how the assistant should speak. Leave it blank for the default: short, friendly, and answering only from your pages. | `Answer warmly, in a few sentences.` |
| Offer voice as well as chat? | Voice adds a microphone button. xAI voice uses the chat key. Deepgram and Vapi use separate keys (step 4) and leave chat on `ai`. | `Y` |
| Add another site? | One deployment can answer for several sites, each on its own agent address. | `n` |
| Vercel project address | Optional. Your project's `*.vercel.app` address, so it answers before DNS is ready. You can come back for it once the project exists (step 2). | `acme-doorman.vercel.app` |

At the end you get:

![The settings printed at the end of the form](images/setup-result.png)

- **`DOORMAN_SITES`**, the value for your sites.
- **`DOORMAN_ALIASES`**, if you gave the Vercel project address.
- **`VISITOR_SALT`**, a new random secret. Visitor rate limits use it so that IP addresses aren't stored.
- The DNS record and the script tag for each site.
- The same values as `.env` lines, if you want to run the server on your computer first.

Keep the window open for the next steps.

## 2. Create the Vercel project

1. Push this repository to your own GitHub account (or fork it).
2. In Vercel, choose **Add New → Project** and import it.
3. Leave **Framework Preset** on **Other** and the root directory as it is. `vercel.json` already sets the install and build commands.
4. Don't deploy yet if Vercel lets you add settings first: you can add them on the next screen. If it deploys anyway, that's fine; you'll redeploy in step 5.

Your project's address is under **Settings → Domains**, such as `acme-doorman.vercel.app`. If you skipped that question in the form, run `npm run setup` again and give it, or write `DOORMAN_ALIASES` yourself: `{"acme-doorman.vercel.app":"acme-coffee"}`.

## 3. Add a database

The server keeps conversations, page text and rate-limit counters in Postgres. Give this project its own database.

1. In the project, open **Storage** and connect a **Neon** Postgres database. Create a new one rather than reusing one another app uses.
2. Connect it to this project only. Neon then sets `DATABASE_URL` for you.

Any other Postgres works too: set `DATABASE_URL` to its connection string yourself. A pooled connection string is fine. The tables are created on the first request.

## 4. Add the settings

Open **Settings → Environment Variables** and add each of these for **Production**:

| Name | Value |
| --- | --- |
| `DOORMAN_SITES` | From the form. Paste it exactly as printed, starting with `[`, with no quotes around it. |
| `DOORMAN_ALIASES` | From the form, or the line you wrote in step 2. |
| `VISITOR_SALT` | From the form. Mark it **Sensitive**. |
| `XAI_API_KEY` | Default chat key, and the key xAI voice uses. Mark it **Sensitive**. If `ai.api_key_env` names another variable, set that one for chat instead. |
| `ANTHROPIC_API_KEY` | For Claude, set `ai.base_url` to `https://api.anthropic.com/v1`, `ai.api_key_env` to `ANTHROPIC_API_KEY` and `ai.model` to `claude-haiku-5-5`, `claude-sonnet-5-5` or `claude-opus-5-5`. Keep the actual key in the server environment or the site key manager. Voice uses a separate key. |
| `META_API_KEY` | Optional for [Meta Muse](https://dev.meta.ai/docs/models). Set `ai.base_url` to `https://api.meta.ai/v1`, `ai.api_key_env` to `META_API_KEY` and `ai.model` to `muse-spark-1.3` or another supported Muse chat model. Voice uses a separate key. |
| `DOORMAN_VOICE_PROVIDER` | Optional. `xai` (default), `openai`, `gemini`, `deepgram` or `vapi`, for sites that omit `voice_provider`. A site's own value wins. |
| `OPENAI_API_KEY` / `GEMINI_API_KEY` | Only when voice is on OpenAI or Gemini while chat is on another provider. Mark it **Sensitive**. With chat on the same provider, voice uses the chat key, unless the site sets `ai.voice_key_env`: then voice always uses the variable it names. |
| `VAPI_API_KEY` | Private key for Vapi voice. Mark it **Sensitive**. A site can name its own variable with `ai.voice_key_env`. |
| `DEEPGRAM_API_KEY` | Deepgram voice only. Mark it **Sensitive**. Leave it out when voice stays on xAI. If a site or `DOORMAN_VOICE_PROVIDER` still selects `deepgram` and this key is missing, the microphone stays hidden and `/v1/voice/session` is turned off. It does not switch the provider back to xAI. Chat does not read it. |
| `DATABASE_URL` | Already there if Neon set it in step 3. |
| `DOORMAN_POSITION` | Optional. Where the widget button sits: `bottom-right` (default), `bottom-left`, `bottom-center`, `middle-right` or `middle-left`. |
| `RESEND_API_KEY` | Optional. With `DOORMAN_LEAD_FROM`, emails each captured visitor request to the owner. Mark it **Sensitive**. |
| `DOORMAN_LEAD_FROM` | The From address for those emails, on a domain you verified in Resend. Example: `Doorman <leads@acme-coffee.example>`. |
| `DOORMAN_LEAD_EMAIL` | Optional inbox used when a site does not set `leads.owner_email`. |
| `DOORMAN_LEAD_WEBHOOK_URL` | Optional HTTPS endpoint for every site that does not set its own `leads.webhook_url`. |
| `DOORMAN_LEAD_WEBHOOK_SECRET` | Optional HMAC secret for that webhook. Mark it **Sensitive**. |

Never set `DOORMAN_ALLOW_PRIVATE`, `DOORMAN_DOMAIN` or `DOORMAN_AI_BASE_URL` on Vercel: they're for a local run.

To try Vapi privately first, set `VAPI_API_KEY` and leave `voice_provider` and `DOORMAN_VOICE_PROVIDER` as they are. If the site has the hosted console, choose Vapi in a draft and test it in **Playground → Voice**: the draft call reaches only you, and visitors keep the current provider until you publish. Without the console, test Vapi on a separate site or deployment that visitors don't use.

Setting `"voice_provider": "vapi"` on a site in `DOORMAN_SITES`, or `DOORMAN_VOICE_PROVIDER=vapi`, makes Vapi live for that site's visitors as soon as the deployment runs with a working key. It is not a preview. For a new site choose `ai.voice_model: gpt-5.4-mini` explicitly and use `Clara` or another supported voice. Omitted model settings retain the legacy selection until the January 14 retirement policy resolves it to the allowed replacement. [Review the choices and data flow](../README.md#voice-providers). Calls start fresh and use the site overview without live lookup or actions. Vapi and its providers can charge for test and visitor calls.

To use Deepgram for voice, set `DEEPGRAM_API_KEY` and either `DOORMAN_VOICE_PROVIDER` to `deepgram` or `"voice_provider": "deepgram"` on a site inside `DOORMAN_SITES`. Chat stays on `ai.base_url`, `ai.model`, and `ai.api_key_env` (xAI and `XAI_API_KEY` unless you change those). The Deepgram key stays on the server: the browser gets a token that lasts about 30 seconds and is only used to open the call. The call keeps going after the token expires.

Optional Deepgram fields, and the environment variable used when the site omits that field:

| Site field | Environment | Default |
| --- | --- | --- |
| `deepgram.voice` | `DEEPGRAM_VOICE` | `aura-2-thalia-en` |
| `deepgram.listen_model` | `DEEPGRAM_LISTEN_MODEL` | `nova-3` |
| `deepgram.think_provider` | `DEEPGRAM_THINK_PROVIDER` | `open_ai` (Deepgram-managed; no second key) |
| `deepgram.think_model` | `DEEPGRAM_THINK_MODEL` | `gpt-4o-mini` |
| `deepgram.endpoint` | `DEEPGRAM_ENDPOINT` | `wss://agent.deepgram.com/v1/agent/converse` |

A site field wins. The same list is in [Voice providers](../README.md#voice-providers). A regional socket looks like `wss://api.eu.deepgram.com/v1/agent/converse` (`us`, `eu`, `au`, and `in`). The token for those hosts is minted on that host. Any other socket still mints the token on `api.deepgram.com`.

From a terminal instead, after `npx vercel link`:

```sh
npx vercel env add DOORMAN_SITES production    # paste the value when asked
npx vercel env add DOORMAN_ALIASES production
npx vercel env add VISITOR_SALT production
npx vercel env add XAI_API_KEY production
npx vercel env add DOORMAN_VOICE_PROVIDER production   # optional: xai, openai, gemini, deepgram or vapi
npx vercel env add OPENAI_API_KEY production           # only when voice uses OpenAI and chat doesn't
npx vercel env add GEMINI_API_KEY production           # only when voice uses Gemini and chat doesn't
npx vercel env add VAPI_API_KEY production             # only when voice uses Vapi
npx vercel env add DEEPGRAM_API_KEY production         # only when voice uses Deepgram
```

Not sure a value is right? Check it before you save it:

```sh
npm run setup -- --check '[{"id":"acme-coffee", ...}]'
pbpaste | npm run setup -- --check -       # macOS: checks what you copied
```

![Checking a value](images/setup-check.png)

## 5. Deploy

Open **Deployments**, then **Redeploy** on the latest one (or push a commit). The server reads its settings when it starts, so every change to them needs a redeploy.

If `DOORMAN_SITES` can't be used, the server doesn't start: every request fails, and the project's **Logs** name the site and the field, for example `DOORMAN_SITES: site "acme-coffee": website must start with https://`. Fix the value, or build a new one with `npm run setup`, and redeploy.

Check it answers on the project address (this needs `DOORMAN_ALIASES`; without it, wait for step 6 and use the agent address):

```sh
curl https://acme-doorman.vercel.app/
# Doorman.ai answers here for Acme Coffee.
```

The first request also starts reading your website's pages in the background. A reply right after that may say the assistant can't answer yet; try again a minute later. The pages are read again every day.

## 6. Point the agent address at Vercel

1. In the project, **Settings → Domains**, add the agent address, such as `agent.acme-coffee.example`. Add it here **before** you create the DNS record.
2. Vercel shows a DNS record, usually a CNAME. Create it where you manage your domain's DNS.
3. Wait until Vercel shows the domain as valid and the certificate as issued.

```sh
curl https://agent.acme-coffee.example/.well-known/poppy.json
```

## 7. Add the widget to your website

On every page, just before `</body>`:

```html
<script src="https://agent.acme-coffee.example/embed.js" defer></script>
```

Open your website: the button appears in the corner. If it doesn't, or chat answers with an error, check that the page's address (with or without `www.`) is in **Widget allowed on**; a page that isn't gets HTTP 403.

## Change something later

The simplest way is to edit the JSON in Vercel, then copy the edited value and check it before you save, by passing it to the check: `npm run setup -- --check '<value>'`, or `pbpaste | npm run setup -- --check -`. Without a value, `--check` reads your local `.env`, not Vercel. Keep each site's id the same. Then redeploy.

You can also run `npm run setup` again, but it writes a new value from its answers alone. If you added fields by hand, such as `ai`, `limits`, `chat`, `agents`, `voice_provider`, or `deepgram`, copy them into the new value before you replace the old one, or they go back to their defaults.

The form covers the common settings. Every field a site can have, such as the AI model, the daily limits and the widget's texts and color, is listed in [Configure the site](../README.md#configure-the-site) and in `SiteConfig` in [`src/sites.ts`](../src/sites.ts). Add them to the JSON by hand; `--check` tells you whether the result is valid.

Lead capture is already on: the assistant offers to take a visitor's email when it cannot answer or the visitor wants a person, and the request is stored. To email the owner, set `RESEND_API_KEY` and `DOORMAN_LEAD_FROM`, and either `DOORMAN_LEAD_EMAIL` or `leads.owner_email` on the site. To POST the same request to a form plugin or CRM, set `leads.webhook_url` (or `DOORMAN_LEAD_WEBHOOK_URL`) and, if you want it signed, `leads.webhook_secret_env` naming a variable that holds the secret. `"leads": { "enabled": false }` turns the offer off for that site. Details are in [Lead capture](../README.md#lead-capture).

## Run it on your computer first

To try it before Vercel, paste the `.env` lines the form printed into a file named `.env`, and add `DATABASE_URL` and `XAI_API_KEY` (or the variable named by `ai.api_key_env`). For Deepgram voice, also add `DEEPGRAM_API_KEY` and set `DOORMAN_VOICE_PROVIDER=deepgram`, unless the site JSON already sets `voice_provider`. Then:

```sh
npm run migrate
npm run dev
```

To try it with a website on `http://localhost`, answer the form with `npm run setup -- --local`, and set `DOORMAN_ALLOW_PRIVATE=1` in `.env`. Never set that on Vercel. See [Quick start](../README.md#quick-start) for the rest of the local settings.
