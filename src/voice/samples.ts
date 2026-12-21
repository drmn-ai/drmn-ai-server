/** The same fixed, public sentence as the WordPress voice picker. No visitor content. */
import type { VoiceProvider } from './deepgram.ts';
import { GEMINI_API, OPENAI_API } from './realtime.ts';
import { urls } from '../providers.ts';

const prompt = 'Hi there! Thanks for stopping by. How can I help you today?';
const maximum = 2_000_000;

function request(provider: Exclude<VoiceProvider, 'vapi'>, voice: string, key: string, alternate: boolean) {
	const bearer = { Authorization: 'Bearer ' + key };
	switch (provider) {
		case 'xai':
			return { url: urls.xai + '/tts', headers: bearer,
				body: { text:prompt, voice_id:voice, language:'en', output_format:{ codec:'mp3' } } };
		case 'openai':
			return { url: OPENAI_API + '/audio/speech', headers: bearer,
				body: { model:'gpt-4o-mini-tts', voice, input:prompt, response_format:'mp3' } };
		case 'gemini':
			return {
				url: GEMINI_API + '/models/gemini-3.8-flash-tts:generateContent',
				headers: { 'x-goog-api-key': key },
				body: {
					contents:[{ parts:[{ text:prompt }] }],
					generationConfig: { responseModalities:['AUDIO'], speechConfig: {
						voiceConfig: alternate ? {voice} : { prebuiltVoiceConfig:{ voiceName:voice } },
					} },
				},
			};
		case 'deepgram':
			return { url:'https://api.deepgram.com/' + (voice.startsWith('flux-') ? 'v2' : 'v1') + '/speak?model=' + encodeURIComponent(voice),
				headers:{ Authorization:'Token ' + key }, body:{ text:prompt } };
	}
}

// Earlier Gemini TTS models return raw 16-bit mono PCM.
function wav(bytes: Buffer, rate: number) {
	if (rate < 8000 || rate > 96000 || bytes.length % 2) throw Error('Invalid audio');
	const header = Buffer.alloc(44);
	header.write('RIFF'); header.writeUInt32LE(36 + bytes.length,4);
	header.write('WAVEfmt ',8); header.writeUInt32LE(16,16);
	header.writeUInt16LE(1,20); header.writeUInt16LE(1,22);
	header.writeUInt32LE(rate,24); header.writeUInt32LE(rate*2,28);
	header.writeUInt16LE(2,32); header.writeUInt16LE(16,34);
	header.write('data',36); header.writeUInt32LE(bytes.length,40);
	return Buffer.concat([header,bytes]);
}

async function read(response: Response) {
	const reader = response.body?.getReader();
	if (!reader) throw Error('Missing audio');
	let length = 0;
	const chunks: Uint8Array[] = [];
	while (true) {
		const { value, done } = await reader.read();
		if (done) return Buffer.concat(chunks);
		length += value.length;
		if (length > 2_800_000) {
			await reader.cancel();
			throw Error('Sample too large');
		}
		chunks.push(value);
	}
}

export async function voiceSample(provider: Exclude<VoiceProvider, 'vapi'>, voice: string, key: string, send: typeof fetch = fetch) {
	try {
		const signal = AbortSignal.timeout(21000);
		const post = (alternate:boolean) => {
			const {url,headers,body} = request(provider,voice,key,alternate);
			return send(url, { method:'POST', headers: new Headers({ 'content-type':'application/json', ...headers } as Record<string,string>),
				body:JSON.stringify(body), signal, redirect:'error', cache:'no-store' });
		};
		let res = await post(false);
		if (provider === 'gemini' && res.status === 400) {
			await res.body?.cancel();
			res = await post(true);
		}
		if (!res.ok) {
			await res.body?.cancel();
			return { outcome: [401,403].includes(res.status) ? 'denied' :
				[402,429].includes(res.status) ? 'quota' : [400,404,422].includes(res.status) ? 'unsupported' : 'unavailable' };
		}
		let bytes = await read(res);
		let type = res.headers.get('content-type')?.toLowerCase() || '';
		if (provider === 'gemini') {
			const parts = JSON.parse(bytes.toString()).candidates?.[0]?.content?.parts ?? [];
			const part = parts.find((p: {inlineData?:unknown;inline_data?:unknown}) => p.inlineData || p.inline_data);
			const audio = part?.inlineData || part?.inline_data;
			if (typeof audio?.data !== 'string' || !audio.data) throw Error('No audio');
			bytes = Buffer.from(audio.data,'base64');
			type = String(audio.mimeType ?? audio.mime_type ?? '').toLowerCase();
			if (bytes.length && bytes.toString('ascii',0,4) !== 'RIFF' && !/mp3|mpeg/.test(type))
				bytes = wav(bytes, Number(/rate=(\d+)/.exec(type)?.[1] || 24000));
		} else if (provider === 'xai' && type.includes('json')) {
			const json = JSON.parse(bytes.toString());
			if (typeof json.audio !== 'string') throw Error('No audio');
			bytes = Buffer.from(json.audio, 'base64');
		}
		const wave = bytes.toString('ascii',0,4) === 'RIFF' && bytes.toString('ascii',8,12) === 'WAVE';
		const mpeg = bytes.toString('ascii',0,3) === 'ID3' || (bytes[0] === 255 && (bytes[1] & 224) === 224);
		if ((!wave && !mpeg) || bytes.length > maximum) throw Error('Invalid audio');
		return { outcome:'sample', type:wave?'audio/wav':'audio/mpeg', audio:bytes.toString('base64') };
	} catch { return { outcome:'unavailable' }; }
}

