#!/usr/bin/env node
// reppy: a command-line client for Reppy's assistant connector (the MCP server at <api>/mcp). It connects the way Claude
// or ChatGPT do (discovery, dynamic client registration, PKCE, loopback redirect, refresh), so it doubles as an end to end
// check of the connector. Tokens live in ~/.config/reppy-cli (mode 0600).
import crypto from 'node:crypto';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { discover, register, authorizeUrl, pkce, exchange, fresh, saveSession, loadSession, dropSession } from './oauth.js';

const USAGE = `usage: reppy [--api <base>] [--json] <command>
  login [--email <e2e-*@reppyai.com> --password-env <VAR>]
                                                    sign in (browser); --email signs a test account in headless
  tools                                             list the connector's tools
  call <tool> [json-args]                           call one tool
  app <METHOD> <path> [json-body]                   call the Reppy app API with the app session (headless login only)
  logout                                            revoke the connection in Reppy and the tokens, drop the cache
--api defaults to https://api.reppyai.com.`;

const argv = process.argv.slice(2);
const flag = name => { const i = argv.indexOf(name); if (i < 0) return undefined; const v = argv[i + 1]; argv.splice(i, 2); return v; };
const bool = name => { const i = argv.indexOf(name); if (i < 0) return false; argv.splice(i, 1); return true; };
const API = (flag('--api') || process.env.REPPY_API || 'https://api.reppyai.com').replace(/\/$/, '');
const JSON_OUT = bool('--json');
const [command, ...rest] = argv;
const PROTOCOL = '2025-11-25';
const out = value => console.log(JSON_OUT || typeof value !== 'string' ? JSON.stringify(value, null, JSON_OUT ? 0 : 2) : value);
const die = message => { console.error(`reppy: ${message}`); process.exit(1); };

// Clerk's Frontend API in native mode: the client JWT travels in the Authorization header, as Clerk's mobile SDKs do.
function clerkFapi(issuer, clientAuth = '') {
  const call = async (path, form, method = 'POST') => {
    const url = new URL(path, issuer); url.searchParams.set('_is_native', '1');
    const r = await fetch(url, { method, redirect: 'manual', headers: { ...(form ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
      ...(clientAuth ? { Authorization: clientAuth } : {}) }, body: form ? new URLSearchParams(form) : undefined });
    if (r.headers.get('authorization')) clientAuth = r.headers.get('authorization');
    const text = await r.text(); let body; try { body = JSON.parse(text); } catch { body = text; }
    if (r.status >= 400) throw new Error(`Clerk ${method} ${path} -> ${r.status}: ${body?.errors?.[0]?.code || ''} ${body?.errors?.[0]?.long_message || ''}`);
    return { status: r.status, location: r.headers.get('location'), body };
  };
  return { call, auth: () => clientAuth };
}

// Headless sign-in for e2e-*@reppyai.com test accounts, which have no mailbox: password sign-in (the password read from the
// env var --password-env names), or, only when no password is given, a one-time sign-in ticket minted with a Clerk secret key.
async function headlessSignIn(issuer, email, passwordEnv) {
  if (!/^e2e-[^@]+@reppyai\.com$/.test(email)) die('headless sign-in is for e2e-*@reppyai.com test accounts only');
  const fapi = clerkFapi(issuer);
  await fapi.call('/v1/client', null, 'GET');
  let done;
  if (passwordEnv) {
    const password = process.env[passwordEnv];
    if (!password) die(`${passwordEnv} is not set`);
    done = (await fapi.call('/v1/client/sign_ins', { strategy: 'password', identifier: email, password })).body;
  } else if (process.env.REPPY_CLERK_SECRET_KEY) {
    const bapi = async (path, body) => {
      const r = await fetch(`https://api.clerk.com/v1${path}`, { method: body ? 'POST' : 'GET',
        headers: { Authorization: `Bearer ${process.env.REPPY_CLERK_SECRET_KEY}`, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
      if (!r.ok) die(`Clerk backend ${path} -> ${r.status}`);
      return r.json();
    };
    const [user] = await bapi(`/users?email_address=${encodeURIComponent(email)}`);
    if (!user) die(`no account for ${email}`);
    const { token } = await bapi('/sign_in_tokens', { user_id: user.id, expires_in_seconds: 300 });
    done = (await fapi.call('/v1/client/sign_ins', { strategy: 'ticket', ticket: token })).body;
  } else die('headless sign-in needs --password-env <VAR> (or REPPY_CLERK_SECRET_KEY for a sign-in ticket)');
  if (done.response?.status !== 'complete') die(`sign-in not complete: ${done.response?.status}`);
  return { fapi, sessionId: done.response.created_session_id, userId: done.client?.sessions?.find(x => x.id === done.response.created_session_id)?.user?.id };
}

// A loopback redirect on a free port, as RFC 8252 asks of native apps.
function loopback() {
  let deliver;
  const got = new Promise(resolve => { deliver = resolve; });
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname !== '/callback') { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end('Reppy CLI is connected. You can close this tab.');
    deliver(url.searchParams);
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () =>
    resolve({ redirectUri: `http://127.0.0.1:${server.address().port}/callback`, got, close: () => server.close() })));
}

async function login() {
  const email = flag('--email'), passwordEnv = flag('--password-env');
  const { mcp, prm, as } = await discover(API);
  const cb = await loopback();
  try {
    const client = await register(as, cb.redirectUri);
    const { verifier, challenge } = pkce();
    const state = crypto.randomBytes(12).toString('base64url');
    const scope = [...new Set([...(prm.scopes_supported || []), 'openid', 'offline_access'])].join(' ');
    const params = { clientId: client.client_id, redirectUri: cb.redirectUri, scope, resource: prm.resource, challenge, state };
    let app = null;
    if (email) {
      const signed = await headlessSignIn(as.issuer, email, passwordEnv);
      // The consent step a browser shows; Clerk answers with the redirect, which the CLI follows to its own loopback.
      const url = authorizeUrl(as, params);
      const consent = await signed.fapi.call(`/v1/me/oauth/consent/${client.client_id}`, { consented: 'true', ...Object.fromEntries(url.searchParams) });
      let location = consent.location || consent.body?.response?.redirect_uri;
      if (!location && typeof consent.body === 'string') {
        const field = n => new RegExp(`name="${n}" value="([^"]+)"`).exec(consent.body)?.[1];
        location = `${cb.redirectUri}?code=${field('code')}&state=${field('state')}`;
      }
      if (!location?.startsWith(cb.redirectUri)) die(`consent did not redirect to the loopback (${consent.status})`);
      await fetch(location);
      app = { clientAuth: signed.fapi.auth(), sessionId: signed.sessionId, userId: signed.userId };
    } else {
      const url = authorizeUrl(as, params).href;
      console.error(`Open this URL to connect Reppy:\n${url}`);
      try { spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [url], { stdio: 'ignore', detached: true }).on('error', () => {}).unref(); } catch {}
    }
    const back = await cb.got;
    if (back.get('error')) die(`authorization refused: ${back.get('error')} ${back.get('error_description') || ''}`);
    if (back.get('state') !== state) die('state mismatch on the redirect');
    const session = await exchange({ api: API, mcp, resource: prm.resource, issuer: as.issuer, tokenEndpoint: as.token_endpoint,
      revocationEndpoint: as.revocation_endpoint, clientId: client.client_id, redirectUri: cb.redirectUri, app }, { code: back.get('code'), verifier });
    saveSession(session);
    const claims = JSON.parse(Buffer.from(session.accessToken.split('.')[1] || '', 'base64url').toString() || '{}');
    out({ connected: true, api: API, clientId: client.client_id, sub: claims.sub, aud: claims.aud, expiresAt: new Date(session.expiresAt).toISOString(), appSession: !!app });
  } finally { cb.close(); }
}

const parseRpc = async r => {
  const text = await r.text();
  if ((r.headers.get('content-type') || '').includes('text/event-stream')) {
    const data = text.split('\n').filter(l => l.startsWith('data:')).map(l => l.slice(5).trim()).filter(Boolean).pop();
    return data ? JSON.parse(data) : null;
  }
  try { return JSON.parse(text); } catch { return { status: r.status, text }; }
};

async function mcp(method, params) {
  let session = loadSession(API) || die('not signed in: run reppy login');
  const post = (body, token) => fetch(session.mcp, { method: 'POST', headers: { 'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': PROTOCOL, Authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
  let id = 0;
  const send = async (m, p, notify = false) => {
    const body = { jsonrpc: '2.0', ...(notify ? {} : { id: ++id }), method: m, ...(p ? { params: p } : {}) };
    let r = await post(body, (session = await fresh(session)).accessToken);
    if (r.status === 401) { await r.text(); r = await post(body, (session = await fresh(session, { force: true })).accessToken); }
    if (r.status === 401) die(`refused (401): ${r.headers.get('www-authenticate') || ''}`);
    return notify ? null : parseRpc(r);
  };
  await send('initialize', { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: 'reppy-cli', version: '1' } });
  await send('notifications/initialized', null, true);
  return send(method, params);
}

async function appToken(session) {
  if (!session?.app) die('no app session: the app API needs a headless login (reppy login --email ...)');
  const r = await clerkFapi(session.issuer, session.app.clientAuth).call(`/v1/client/sessions/${session.app.sessionId}/tokens`, {});
  return r.body.jwt;
}
async function appApi(method, path, body, session = loadSession(API)) {
  const r = await fetch(API + path, { method, headers: { Authorization: `Bearer ${await appToken(session)}`, 'X-Reppy-Sync-Protocol': '2',
    ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text(); let parsed; try { parsed = JSON.parse(text); } catch { parsed = text; }
  return { status: r.status, body: parsed };
}

async function logout() {
  const session = loadSession(API) || die('not signed in');
  const report = {};
  // Tokens first: revoking the connection in Reppy also deletes the registered client, after which Clerk refuses revocation.
  // Only the refresh token: Clerk answers 400 for its JWT access tokens, which the Reppy revoke below refuses instead.
  if (session.revocationEndpoint && session.refreshToken) {
    const r = await fetch(session.revocationEndpoint, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: session.refreshToken, token_type_hint: 'refresh_token', client_id: session.clientId }) });
    await r.text(); report.refreshTokenRevoked = r.status;
  }
  if (session.app) {
    // The Reppy connection list names the client; every "Reppy CLI" row of this account is this tool's.
    const list = await appApi('GET', '/api/assistant/connections', null, session);
    const mine = (list.body?.connections || []).filter(c => c.clientName === 'Reppy CLI');
    report.connectionsRevoked = [];
    for (const c of mine) report.connectionsRevoked.push({ id: c.id, status: (await appApi('DELETE', `/api/assistant/connections/${c.id}`, null, session)).status });
  } else report.connections = 'not revoked here: no app session; disconnect in Reppy Settings';
  if (session.app) {
    try { await clerkFapi(session.issuer, session.app.clientAuth).call(`/v1/client/sessions/${session.app.sessionId}/end`, {}); report.appSessionEnded = true; }
    catch (e) { report.appSessionEnded = e.message; }
  }
  dropSession(API);
  out(report);
}

const json = (text, what) => { try { return text ? JSON.parse(text) : undefined; } catch { die(`${what} is not JSON`); } };
const show = res => {
  if (JSON_OUT) return out(res);
  if (res?.error) return out(res.error);
  const content = res?.result?.content;
  if (content) { if (res.result.isError) console.error('tool error:'); for (const c of content) console.log(c.text ?? JSON.stringify(c)); process.exitCode = res.result.isError ? 2 : 0; return; }
  out(res?.result ?? res);
};

const commands = {
  login,
  logout,
  tools: async () => { const r = await mcp('tools/list', {}); JSON_OUT ? out(r) : r.result.tools.forEach(t => console.log(`${t.annotations?.readOnlyHint ? 'read ' : 'write'}  ${t.name}`)); },
  call: async () => { if (!rest[0]) die('usage: reppy call <tool> [json-args]'); show(await mcp('tools/call', { name: rest[0], arguments: json(rest[1], 'args') || {} })); },
  app: async () => { if (!rest[1]) die('usage: reppy app <METHOD> <path> [json-body]'); const r = await appApi(rest[0].toUpperCase(), rest[1], json(rest[2], 'body')); out(r); if (r.status >= 400) process.exitCode = 2; },
};
if (!commands[command]) { console.error(USAGE); process.exit(command ? 1 : 0); }
await commands[command]().catch(e => die(e.message));
