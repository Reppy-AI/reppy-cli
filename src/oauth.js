// OAuth pieces of the reppy CLI, the way Claude or ChatGPT connect to an MCP server: protected resource metadata, the
// authorization server metadata, dynamic client registration, PKCE (S256), code exchange and refresh. Node stdlib only.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const CACHE_DIR = process.env.REPPY_CLI_HOME || path.join(os.homedir(), '.config', 'reppy-cli');
const b64url = buf => Buffer.from(buf).toString('base64url');

export function pkce(verifier = b64url(crypto.randomBytes(32))) {
  return { verifier, challenge: b64url(crypto.createHash('sha256').update(verifier).digest()), method: 'S256' };
}

const getJson = async (fetchImpl, url, init) => {
  const r = await fetchImpl(url, init);
  const text = await r.text();
  let body; try { body = JSON.parse(text); } catch { body = text; }
  if (!r.ok) throw Object.assign(new Error(`${init?.method || 'GET'} ${url} -> ${r.status}: ${text.slice(0, 300)}`), { status: r.status, body });
  return body;
};

// 401 challenge from the MCP endpoint names the protected resource metadata (RFC 9728); fall back to the well-known path.
export async function discover(api, fetchImpl = fetch) {
  const mcp = new URL('/mcp', api).href;
  const r = await fetchImpl(mcp, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'ping' }) });
  await r.text();
  const named = /resource_metadata="([^"]+)"/.exec(r.headers.get('www-authenticate') || '')?.[1];
  const prm = await getJson(fetchImpl, named || new URL('/.well-known/oauth-protected-resource/mcp', api).href);
  const issuer = prm.authorization_servers?.[0];
  if (!issuer) throw new Error('protected resource metadata names no authorization server');
  const as = await getJson(fetchImpl, new URL('/.well-known/oauth-authorization-server', issuer).href);
  if (!as.code_challenge_methods_supported?.includes('S256')) throw new Error('authorization server does not support S256');
  return { mcp, prm, as };
}

export const register = (as, redirectUri, fetchImpl = fetch) => getJson(fetchImpl, as.registration_endpoint, {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ client_name: 'Reppy CLI', redirect_uris: [redirectUri], token_endpoint_auth_method: 'none',
    grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], scope: 'openid profile offline_access' }) });

export function authorizeUrl(as, { clientId, redirectUri, scope, resource, challenge, state }) {
  const url = new URL(as.authorization_endpoint);
  for (const [k, v] of Object.entries({ response_type: 'code', client_id: clientId, redirect_uri: redirectUri, scope, state,
    code_challenge: challenge, code_challenge_method: 'S256', resource })) url.searchParams.set(k, v);
  return url;
}

const tokenRequest = (session, params, fetchImpl) => getJson(fetchImpl, session.tokenEndpoint, {
  method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams({ ...params, client_id: session.clientId, resource: session.resource }) });

const withTokens = (session, tok, now) => ({ ...session, accessToken: tok.access_token,
  // A server that does not rotate keeps the old refresh token valid.
  refreshToken: tok.refresh_token || session.refreshToken, expiresAt: now + (tok.expires_in ?? 3600) * 1000 });

export async function exchange(session, { code, verifier }, fetchImpl = fetch, now = Date.now()) {
  return withTokens(session, await tokenRequest(session, { grant_type: 'authorization_code', code, redirect_uri: session.redirectUri, code_verifier: verifier }, fetchImpl), now);
}

// A token within a minute of expiry is refreshed before use; `force` refreshes after a 401.
export async function fresh(session, { fetchImpl = fetch, now = Date.now(), force = false, save = saveSession } = {}) {
  if (!force && session.expiresAt - 60000 > now) return session;
  if (!session.refreshToken) throw new Error('token expired and no refresh token: run reppy login');
  const next = withTokens(session, await tokenRequest(session, { grant_type: 'refresh_token', refresh_token: session.refreshToken }, fetchImpl), now);
  save(next);
  return next;
}

const cacheFile = api => path.join(CACHE_DIR, `${new URL(api).host}.json`);
export function saveSession(session) {
  fs.mkdirSync(CACHE_DIR, { recursive: true, mode: 0o700 });
  const file = cacheFile(session.api);
  fs.writeFileSync(file, JSON.stringify(session, null, 2), { mode: 0o600 });
  fs.chmodSync(file, 0o600);
}
export function loadSession(api) {
  try { return JSON.parse(fs.readFileSync(cacheFile(api), 'utf8')); } catch { return null; }
}
export const dropSession = api => fs.rmSync(cacheFile(api), { force: true });
