#!/usr/bin/env node
// bittorrented-music: publish your own songs to bittorrented.com/free-music from a terminal.
//   curl -fsSL https://bittorrented.com/mcp/cli.js -o ~/.local/bin/bittorrented-music && chmod +x ~/.local/bin/bittorrented-music
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const SITE = (process.env.BITTORRENTED_URL || 'https://bittorrented.com').replace(/\/+$/, '');
const CLIENT = 'bittorrented-music-cli';
const KEEP = path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'bittorrented-music', 'auth.json');
const HELP = `bittorrented-music: publish your own songs as a torrent on bittorrented.com/free-music

  bittorrented-music login                 sign in (shows a code to confirm in a browser)
  bittorrented-music publish --artist "Band" --title "Album" --mine [options] <song or folder> ...
      --cover <picture>   --genre <genre>   --year <yyyy>
      --mine              you own this music and want it given away free (required)
  bittorrented-music status [id]           one release, or the latest
  bittorrented-music find <words>          search what is already published
  bittorrented-music logout

Songs go in file name order; a leading "01 - " is dropped from the title. Needs Node 20 or newer.`;

const die = (text) => { console.error(text); process.exit(1); };
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const form = (url, body) => fetch(SITE + url, { method: 'POST', body: new URLSearchParams(body) }).then(async (r) => ({ ok: r.ok, body: await r.json() }));

function save(token) {
  fs.mkdirSync(path.dirname(KEEP), { recursive: true, mode: 0o700 });
  fs.writeFileSync(KEEP, JSON.stringify({ access: token.access_token, refresh: token.refresh_token, until: Date.now() + (token.expires_in - 60) * 1000 }), { mode: 0o600 });
}

async function access() {
  let kept;
  try { kept = JSON.parse(fs.readFileSync(KEEP, 'utf8')); } catch { die('Not signed in. Run: bittorrented-music login'); }
  if (Date.now() < kept.until) return kept.access;
  const { ok, body } = await form('/oauth/token', { grant_type: 'refresh_token', refresh_token: kept.refresh, client_id: CLIENT });
  if (!ok) die('Your sign-in ended. Run: bittorrented-music login');
  save(body);
  return body.access_token;
}

async function login() {
  const { ok, body } = await form('/oauth/device-code', { client_id: CLIENT });
  if (!ok) die(body.error_description || 'Could not start the sign-in');
  console.log(`Open ${body.verification_uri_complete}\nand check that it shows ${body.user_code}`);
  for (const end = Date.now() + body.expires_in * 1000; Date.now() < end; ) {
    await sleep(body.interval * 1000);
    const answer = await form('/oauth/token', { grant_type: 'urn:ietf:params:oauth:grant-type:device_code', device_code: body.device_code, client_id: CLIENT });
    if (answer.ok) { save(answer.body); return console.log('Signed in.'); }
    if (answer.body.error !== 'authorization_pending') die(answer.body.error_description || answer.body.error);
  }
  die('The code ran out. Try again.');
}

async function tool(name, args) {
  const response = await fetch(`${SITE}/mcp`, {
    method: 'POST',
    headers: { authorization: `Bearer ${await access()}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  if (response.status === 401) die('Your sign-in ended. Run: bittorrented-music login');
  const { result, error } = await response.json();
  if (error) die(error.message);
  if (result.isError) die(result.content[0].text);
  return result.structuredContent;
}

async function send(file) {
  const response = await fetch(`${SITE}/mcp/files`, { method: 'POST', headers: { authorization: `Bearer ${await access()}`, 'content-type': 'application/octet-stream' }, body: await fs.openAsBlob(file) });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) die(`${file}: ${body.error || response.status}`);
  return body.id;
}

function show(release) {
  console.log(`${release.artist} - ${release.title}: ${release.status}${release.doing ? ` (${release.doing})` : ''}${release.error ? `: ${release.error}` : ''}`);
  if (release.page) console.log(`  ${release.page}\n  ${release.magnet}`);
}

async function publish(args) {
  const opts = {};
  const paths = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--mine') opts.mine = true;
    else if (['--artist', '--title', '--cover', '--genre', '--year'].includes(args[i])) opts[args[i].slice(2)] = args[(i += 1)];
    else if (args[i].startsWith('--')) die(`Unknown option ${args[i]}`);
    else paths.push(args[i]);
  }
  if (!opts.artist || !opts.title || !paths.length) die(HELP);
  if (!opts.mine) die('Add --mine to say that you own this music and want it given away free.');
  const audio = /\.(mp3|wav|flac|m4a|ogg|opus)$/i;
  const songs = paths.flatMap((one) => (fs.statSync(one).isDirectory() ? fs.readdirSync(one).filter((n) => audio.test(n)).sort((a, b) => a.localeCompare(b, undefined, { numeric: true })).map((n) => path.join(one, n)) : [one]));
  if (!songs.length) die('No songs found there.');
  const ids = [];
  for (const [at, song] of songs.entries()) {
    console.log(`Sending ${at + 1}/${songs.length} ${path.basename(song)}`);
    ids.push(await send(song));
  }
  const titles = songs.map((song) => path.basename(song).replace(/\.[a-z0-9]+$/i, '').replace(/^\d{1,3}\s*[-.)]\s*/, ''));
  let release = await tool('publish_release', {
    artist: opts.artist, title: opts.title, song_urls: ids, song_titles: titles, i_own_this: true,
    ...(opts.genre ? { genre: opts.genre } : {}), ...(opts.year ? { year: opts.year } : {}), ...(opts.cover ? { cover_url: await send(opts.cover) } : {}),
  });
  for (let step = ''; release.status === 'working'; ) {
    if (release.doing !== step) console.log(`  ${(step = release.doing)}`);
    await sleep(3000);
    release = await tool('release_status', { id: release.id });
  }
  show(release);
  if (release.status !== 'live') process.exit(1);
}

(async () => {
  const [command, ...rest] = process.argv.slice(2);
  if (command === 'login') return login();
  if (command === 'publish') return publish(rest);
  if (command === 'status') { const got = await tool('release_status', rest[0] ? { id: rest[0] } : {}); return (got.releases || [got]).forEach(show); }
  if (command === 'find') return (await tool('find_music', { query: rest.join(' ') })).music.forEach((one) => console.log(`${one.name}\n  ${one.magnet}`));
  if (command === 'logout') {
    try { await form('/oauth/revoke', { token: JSON.parse(fs.readFileSync(KEEP, 'utf8')).refresh }); } catch { /* nothing kept */ }
    fs.rmSync(KEEP, { force: true });
    return console.log('Signed out.');
  }
  console.log(HELP);
})().catch((error) => die(error.message));
