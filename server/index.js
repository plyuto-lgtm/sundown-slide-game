// The game's own server on Cloudflare: lab.plyuto.design/sundown-slide.
import { BLOCKED, laps } from './laps.js';

export { Laps } from './laps.js';

const GAME = '/sundown-slide';
const closed = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Sundown Slide</title>
<style>body{margin:0;min-height:100svh;box-sizing:border-box;padding:36px;display:grid;align-content:space-between;background:#090909;color:#fff6ec;font:300 20px system-ui,sans-serif}h1{margin:0;font-weight:200;font-size:clamp(50px,11vmin,144px);line-height:1}p{margin:0}</style>
<h1>Sundown Slide</h1><p>Not available in your country.</p></html>`;

// The files are kept for a year. One that isn't there must not be: during a release it may turn up a minute later
const file = async (request, env) => {
	const response = await env.ASSETS.fetch(request);
	if (response.status !== 404) return response;
	const headers = new Headers(response.headers);
	headers.set('Cache-Control', 'no-store');
	return new Response(response.body, { status: 404, headers });
};

// The engine recording is licensed for use in this game, not for passing on as sound files. So it is not in this repository: it lies in a
// private KV store and is given only to the game's own page.
// A browser says who is asking in Sec-Fetch-*, an older one only in Referer; an address typed in, a link or another site gets 403.
const SOUNDS = new Map([
	[`${GAME}/sound/m4.mp3`, ['m4.mp3', 'audio/mpeg']],
	[`${GAME}/sound/m4.json`, ['m4.json', 'application/json']],
]);

const ownPage = ({ headers, url }) => {
	const site = headers.get('Sec-Fetch-Site');
	if (site) return site === 'same-origin' && headers.get('Sec-Fetch-Dest') === 'empty';
	return headers.get('Referer')?.startsWith(`${new URL(url).origin}/`) ?? false;
};

const no = (status, headers) => new Response(null, { status, headers: { 'Cache-Control': 'no-store', ...headers } });

const sound = async (request, env, [key, type]) => {
	if (request.method !== 'GET') return no(405, { Allow: 'GET' });
	if (!ownPage(request)) return no(403);
	const body = await env.SOUND?.get(key, { type: 'stream', cacheTtl: 86400 });
	if (!body) return no(404);
	return new Response(body, { headers: { 'Content-Type': type, 'Cache-Control': 'private, max-age=604800', 'X-Robots-Tag': 'noindex' } });
};

export default {
	fetch(request, env) {
		const url = new URL(request.url);
		const country = request.cf?.country;
		if (url.pathname === `${GAME}/api` || url.pathname === `${GAME}/api/start`) return laps(request, env, country);
		if (BLOCKED.has(country))
			return new Response(closed, { status: 451, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });
		if (SOUNDS.has(url.pathname)) return sound(request, env, SOUNDS.get(url.pathname));
		if (['/', `${GAME}/`, '/drift-trail'].includes(url.pathname)) return Response.redirect(new URL(GAME, url), 302);
		return file(request, env);
	},
};
