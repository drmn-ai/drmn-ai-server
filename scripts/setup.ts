/**
 * `npm run setup`: a short guided form that builds the settings a deployment needs, starting with
 * DOORMAN_SITES. Nothing is saved or sent anywhere; the values are printed for you to paste into
 * Vercel (or a local .env).
 *
 *     npm run setup                         ask a few questions, print the settings
 *     npm run setup -- --check              check DOORMAN_SITES from the environment or .env
 *     npm run setup -- --check '<json>'     check the value given
 *     pbpaste | npm run setup -- --check -  check the value on standard input
 *     --local                               accept http:// addresses, for a local run only
 *
 * Chat uses the site's ai settings. Voice defaults to xAI and can use a separate provider
 * set with voice_provider or DOORMAN_VOICE_PROVIDER.
 */

import { createInterface } from 'node:readline';
import { readFileSync } from 'node:fs';

// src/sites.ts reads DOORMAN_SITES, and the voice environment, as it loads. A value being fixed
// must not stop this script before it can say what is wrong. Keep those values, clear them for
// the import (so the example site is not validated against them), then put the voice values back
// for the check of the sites the operator actually supplied.
const VOICE_ENV = ['DOORMAN_VOICE_PROVIDER', 'DEEPGRAM_VOICE', 'DEEPGRAM_LISTEN_MODEL', 'DEEPGRAM_THINK_PROVIDER', 'DEEPGRAM_THINK_MODEL', 'DEEPGRAM_ENDPOINT'] as const;
const fromEnv = process.env.DOORMAN_SITES;
const stashedVoice: Record<string, string | undefined> = {};
for (const key of VOICE_ENV) {
	stashedVoice[key] = process.env[key];
	delete process.env[key];
}
delete process.env.DOORMAN_SITES;
const setup = await import('./setup-sites.ts');
const { sitesFromEnv } = await import('../src/sites.ts');
const { voiceKeyEnv } = await import('../src/voice/realtime.ts');
for (const key of VOICE_ENV) {
	if (stashedVoice[key] === undefined) {
		delete process.env[key];
	} else {
		process.env[key] = stashedVoice[key];
	}
}
type SiteAnswers = import('./setup-sites.ts').SiteAnswers;
type SiteConfig = import('../src/sites.ts').SiteConfig;

const args = process.argv.slice(2);
const allowHttp = args.includes('--local');
const color = process.stdout.isTTY === true || process.env.FORCE_COLOR !== undefined;
const paint = (code: string) => (text: string) => (color ? `\x1b[${code}m${text}\x1b[0m` : text);
const bold = paint('1');
const dim = paint('2');
const green = paint('32');
const red = paint('31');
const cyan = paint('36');

if (args.includes('--help') || args.includes('-h')) {
	console.log(readFileSync(new URL(import.meta.url), 'utf8').split('*/')[0].replace(/^\/\*\*\n?|^ \* ?/gm, ''));
	process.exit(0);
}

const checkAt = args.indexOf('--check');
if (checkAt !== -1) {
	process.exit(await check(args[checkAt + 1]));
}
await guide();

/** Checks an existing DOORMAN_SITES value and lists what each site resolves to. */
async function check(given: string | undefined): Promise<number> {
	let raw: string | undefined;
	let source: string;
	if (given === '-') {
		raw = await readStdin();
		source = 'standard input';
	} else if (given !== undefined && !given.startsWith('--')) {
		raw = given;
		source = 'the value given';
	} else {
		raw = fromEnv;
		source = 'DOORMAN_SITES';
	}
	if (raw === undefined || raw.trim() === '') {
		console.log(`${red('✗')} ${source} is empty, so the server would answer only for the example site on agent.example.com.`);
		console.log(`  Run ${cyan('npm run setup')} to build a value.`);
		return 1;
	}
	let sites: SiteConfig[];
	try {
		sites = sitesFromEnv(raw.trim(), allowHttp);
	} catch (e) {
		console.log(`${red('✗')} ${(e as Error).message}`);
		console.log(`  The server won't start with this value. Fix it, or run ${cyan('npm run setup')} to build a new one.`);
		return 1;
	}
	console.log(`${green('✓')} ${source} is valid: ${sites.length === 1 ? '1 site' : `${sites.length} sites`}.\n`);
	for (const s of sites) {
		const features = [s.chat && 'chat', s.voice && 'voice', s.agents && 'personal agents'].filter(Boolean).join(', ') || 'nothing (chat, voice and agents are all off)';
		console.log(`  ${bold(s.name)} ${dim(`(id ${s.id})`)}`);
		console.log(`    answers on    https://${s.domain}`);
		if (s.main_domain !== '') {
			console.log(`    main host     https://${s.main_domain} ${dim('(publishes its own poppy.json for this endpoint)')}`);
		}
		console.log(`    reads pages   ${s.website}`);
		console.log(`    widget on     ${s.origins.join(', ')}`);
		console.log(`    offers        ${features}`);
		console.log(`    AI            ${s.ai.model} at ${s.ai.base_url}, key in ${s.ai.api_key_env}`);
		const voiceLine = !s.voice
			? 'off'
			: s.voice_provider === 'deepgram'
				? `deepgram (${s.deepgram.voice}, ${s.deepgram.listen_model})`
				: `${s.voice_provider} (${s.ai.voice_model}, ${s.ai.voice_name})`;
		console.log(`    voice         ${voiceLine}`);
		console.log(`    instructions  ${s.instructions === '' ? dim('default voice') : `${s.instructions.length} characters`}`);
		console.log(`    leads         ${leadSummary(s)}`);
		console.log('');
	}
	const voiceKey = (s: SiteConfig): string[] => {
		if (!s.voice) {
			return [];
		}
		if (s.voice_provider === 'vapi') return [s.ai.voice_key_env || 'VAPI_API_KEY'];
		if (s.voice_provider === 'deepgram') {
			return ['DEEPGRAM_API_KEY'];
		}
		return [voiceKeyEnv(s.voice_provider, s.ai.base_url, s.ai.api_key_env, s.ai.voice_key_env)];
	};
	const keys = [...new Set(sites.flatMap((s) => [s.ai.api_key_env, ...voiceKey(s)]))];
	const missing = keys.filter((k) => !process.env[k]);
	if (fromEnv !== undefined && given === undefined && missing.length > 0) {
		console.log(`  ${dim(`Not set here: ${missing.join(', ')}. Set ${missing.length === 1 ? 'it' : 'them'} in Vercel next to DOORMAN_SITES.`)}`);
	}
	return 0;
}

/** The guided form. */
async function guide(): Promise<void> {
	const ask = prompter();
	console.log(bold('\nDoorman.ai setup\n'));
	console.log('This builds DOORMAN_SITES, the setting that tells this server which websites it answers for,');
	console.log('and the other settings a deployment needs. Nothing is saved or sent anywhere: the values');
	console.log(`are printed at the end for you to paste into Vercel. Press Enter to take the suggestion in ${dim('[brackets]')}.\n`);

	const sites: SiteAnswers[] = [];
	do {
		console.log(bold(`Site ${sites.length + 1}`));
		sites.push(await askSite(ask, sites));
		console.log(`  ${green('✓')} ${sites[sites.length - 1].name} checks out.\n`);
	} while (await ask.yesNo('Add another site to this deployment?', false));

	const { value, parsed } = setup.sitesValue(sites, allowHttp);

	console.log('');
	console.log(dim("Your Vercel project's own address lets the server answer before DNS is ready. You'll find it"));
	console.log(dim('under Domains once the project exists, such as my-doorman.vercel.app. Leave blank to skip.'));
	const vercelHost = await ask.text('Vercel project address', '', (v) => (v === '' ? null : setup.checkVercelHost(v)));
	const aliases = vercelHost === '' ? '' : setup.aliasesValue(vercelHost, parsed[0].id);
	const salt = setup.newSalt();
	ask.close();

	console.log(`\n${green(bold('All set.'))} In Vercel, open your project, then ${bold('Settings → Environment Variables')}.`);
	console.log('Add each of these for Production (paste the value exactly as shown, with no quotes around it),');
	console.log('then redeploy so the server reads them.\n');
	printVar('DOORMAN_SITES', value, 'the sites this deployment answers for');
	if (aliases !== '') {
		printVar('DOORMAN_ALIASES', aliases, `lets ${vercelHost.trim().toLowerCase()} answer for ${parsed[0].name}`);
	}
	printVar('VISITOR_SALT', salt, 'a new random secret; keep it private');
	console.log(bold('You also need'));
	console.log(`  ${cyan('DATABASE_URL')}   a Postgres database for this project only. Connecting a Neon database`);
	console.log('                 to the project in Vercel (Storage) sets it for you.');
	console.log(`  ${cyan('XAI_API_KEY')}       the default chat key, from console.x.ai. xAI voice uses it too.`);
	console.log('                    Another OpenAI-compatible chat host is ai.base_url, ai.model, and');
	console.log('                    ai.api_key_env. Deepgram voice does not use this key.');
	console.log(`  ${cyan('OPENAI_API_KEY')}    only when voice_provider is "openai" and chat is not on OpenAI.`);
	console.log(`  ${cyan('ANTHROPIC_API_KEY')} optional for Claude at https://api.anthropic.com/v1 (claude-haiku-5-5).`);
	console.log(`  ${cyan('META_API_KEY')}      optional for Meta Muse chat at https://api.meta.ai/v1 (muse-spark-1.3).`);
	console.log(`  ${cyan('GEMINI_API_KEY')}    only when voice_provider is "gemini" and chat is not on Gemini.`);
	console.log('                    Voice on the same provider as chat uses the chat key.');
	console.log(`  ${cyan('VAPI_API_KEY')}      private key for Vapi calls. Use voice_provider "vapi" to opt in.`);
	console.log(`  ${cyan('DEEPGRAM_API_KEY')}  only when voice uses Deepgram. Set voice_provider to "deepgram"`);
	console.log('                    on a site, or DOORMAN_VOICE_PROVIDER=deepgram. The key stays on the server.');
	console.log('                    It pairs with whatever chat provider the site already uses.');
	console.log(`  ${cyan('RESEND_API_KEY')}     optional. With DOORMAN_LEAD_FROM, emails each captured lead to the`);
	console.log('                    site owner. Leads are stored either way.');
	console.log(`  ${cyan('DOORMAN_LEAD_FROM')}  the From address Resend sends with, such as`);
	console.log('                    Doorman <leads@your-domain.com>. The domain must be verified in Resend.');
	console.log(`  ${cyan('DOORMAN_LEAD_EMAIL')} optional inbox used when a site does not set leads.owner_email.`);
	console.log(`  ${cyan('DOORMAN_LEAD_WEBHOOK_URL')}  optional. A site's leads.webhook_url wins.`);
	console.log(`  ${cyan('DOORMAN_LEAD_WEBHOOK_SECRET')}  optional HMAC secret for that webhook.\n`);

	console.log(bold('Then, for each site'));
	for (const s of parsed) {
		console.log(`  ${bold(s.name)}`);
		console.log(`    1. In Vercel, ${bold('Settings → Domains')}: add ${cyan(s.domain)}, then create the DNS record it shows`);
		console.log('       (a CNAME) where you manage that domain.');
		console.log(`    2. On every page of ${s.website}, just before </body>:`);
		console.log(`       ${cyan(`<script src="https://${s.domain}/embed.js" defer></script>`)}`);
	}
	console.log(`\nTo check a value later: ${cyan("npm run setup -- --check '<value>'")}. Full guide: docs/setup.md\n`);

	console.log(dim('For a local run instead, put these lines in .env:'));
	for (const [name, v] of [['DOORMAN_SITES', value], ['DOORMAN_ALIASES', aliases], ['VISITOR_SALT', salt]] as const) {
		if (v === '') {
			continue;
		}
		const line = setup.envLine(name, v);
		console.log(line ?? dim(`# ${name} has both ' and \` in it, which .env can't hold; set it in your shell instead.`));
	}
	console.log('');
}

/** Asks for one site, checking each answer with the server's rules before moving on. */
async function askSite(ask: Prompter, others: SiteAnswers[]): Promise<SiteAnswers> {
	const name = await ask.text('Business name', '', (v) => setup.checkField('name', v, allowHttp, others));
	const website = await ask.text('Website address', '', (v) => setup.checkField('website', setup.normalizeWebsite(v), allowHttp, others), setup.normalizeWebsite);
	console.log(dim('  The agent address is a subdomain you point at this server. The widget and personal agents use it.'));
	const domain = (await ask.text('Agent address', setup.suggestDomain(website), (v) => setup.checkField('domain', v, allowHttp, others))).toLowerCase();
	console.log(dim("  The site id keeps this site's data apart. Keep it once the site is live."));
	const id = await ask.text('Site id', setup.suggestId(name), (v) => setup.checkField('id', v, allowHttp, others));
	console.log(dim('  Only pages on these addresses may show the widget. Separate several with spaces.'));
	const originsText = await ask.text('Widget allowed on', setup.suggestOrigins(website).join(' '), (v) => setup.checkField('origins', setup.splitList(v), allowHttp, others));
	const greeting = await ask.text('Greeting', `Hi! Ask me anything about ${name.trim()}.`, () => null);
	console.log(dim('  Instructions shape how the assistant speaks, in one line. Leave blank for the default voice:'));
	console.log(dim('  short, friendly, and answering only from the pages on the website.'));
	const instructions = await ask.text('Instructions (optional)', '', () => null);
	const voice = await ask.yesNo('  Offer voice as well as chat?', true);
	return {
		name: name.trim(),
		website,
		domain,
		id,
		origins: setup.splitList(originsText),
		greeting: greeting === `Hi! Ask me anything about ${name.trim()}.` ? '' : greeting,
		instructions,
		voice,
	};
}

function leadSummary(s: SiteConfig): string {
	if (!s.leads.enabled) {
		return 'off';
	}
	const parts = ['on, saved in the database'];
	if (s.leads.owner_email !== '') {
		parts.push(`email ${s.leads.owner_email}`);
	}
	if (s.leads.webhook_url !== '') {
		parts.push('webhook set');
	}
	return parts.join(', ');
}

function printVar(name: string, value: string, why: string): void {
	console.log(`${bold(cyan(name))}  ${dim(why)}`);
	console.log(`${value}\n`);
}

interface Prompter {
	text(label: string, suggestion: string, check: (value: string) => string | null, shape?: (value: string) => string): Promise<string>;
	yesNo(label: string, suggestion: boolean): Promise<boolean>;
	close(): void;
}

/**
 * Reads answers line by line. It buffers lines, so answers can also be piped in, one per line,
 * which is how the tests drive it.
 */
function prompter(): Prompter {
	const rl = createInterface({ input: process.stdin, terminal: false });
	const lines = rl[Symbol.asyncIterator]();
	const next = async (prompt: string): Promise<string> => {
		process.stdout.write(prompt);
		const { value, done } = await lines.next();
		if (done) {
			console.log(`\n${red('Setup stopped before the end, so nothing was printed.')}`);
			process.exit(1);
		}
		if (!process.stdin.isTTY) {
			process.stdout.write(`${value}\n`);
		}
		return value.trim();
	};
	return {
		async text(label, suggestion, check, shape) {
			for (;;) {
				const answer = await next(`  ${label}${suggestion === '' ? '' : ` ${dim(`[${suggestion}]`)}`}: `);
				const value = answer === '' ? suggestion : answer;
				if (value === '' && check('') !== null) {
					console.log(`    ${red('✗')} This one is required.`);
					continue;
				}
				const problem = check(value);
				if (problem !== null) {
					console.log(`    ${red('✗')} ${problem}`);
					continue;
				}
				const shaped = shape ? shape(value) : value;
				if (shaped !== value) {
					console.log(`    ${dim(`→ ${shaped}`)}`);
				}
				return shaped;
			}
		},
		async yesNo(label, suggestion) {
			for (;;) {
				const answer = (await next(`${label} ${dim(suggestion ? '[Y/n]' : '[y/N]')} `)).toLowerCase();
				if (answer === '') {
					return suggestion;
				}
				if (['y', 'yes'].includes(answer)) {
					return true;
				}
				if (['n', 'no'].includes(answer)) {
					return false;
				}
				console.log(`    ${red('✗')} Please answer y or n.`);
			}
		},
		close: () => rl.close(),
	};
}

async function readStdin(): Promise<string> {
	// Decode as one stream, so a character split across two chunks stays whole.
	process.stdin.setEncoding('utf8');
	let text = '';
	for await (const chunk of process.stdin) {
		text += chunk;
	}
	return text;
}
