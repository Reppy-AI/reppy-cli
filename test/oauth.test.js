import test from 'node:test';
import assert from 'node:assert/strict';
import { pkce, fresh, authorizeUrl } from '../src/oauth.js';

test('PKCE S256 matches the RFC 7636 appendix B vector', () => {
  const p = pkce('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk');
  assert.equal(p.challenge, 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');
  assert.equal(p.method, 'S256');
  assert.match(pkce().verifier, /^[A-Za-z0-9_-]{43}$/);
});

test('authorize URL carries the challenge, state and resource', () => {
  const url = authorizeUrl({ authorization_endpoint: 'https://as.example/oauth/authorize' },
    { clientId: 'c1', redirectUri: 'http://127.0.0.1:5/callback', scope: 'profile openid', resource: 'https://api.example/mcp', challenge: 'ch', state: 's' });
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(url.searchParams.get('resource'), 'https://api.example/mcp');
  assert.equal(url.searchParams.get('state'), 's');
});

const session = { api: 'https://api.example', tokenEndpoint: 'https://as.example/oauth/token', clientId: 'c1', resource: 'https://api.example/mcp',
  accessToken: 'old', refreshToken: 'rt1', expiresAt: 1_000_000 };
const fakeToken = (reply, calls) => async (url, init) => {
  calls.push({ url, params: Object.fromEntries(new URLSearchParams(init.body)) });
  return new Response(JSON.stringify(reply), { status: 200 });
};

test('a token valid for more than a minute is used as is', async () => {
  const calls = [];
  const s = await fresh(session, { now: 1_000_000 - 61_000, fetchImpl: fakeToken({}, calls), save: () => assert.fail('no save') });
  assert.equal(s, session);
  assert.equal(calls.length, 0);
});

test('a token near expiry refreshes with the resource and keeps a rotated refresh token', async () => {
  const calls = [], saved = [];
  const s = await fresh(session, { now: 1_000_000 - 30_000, fetchImpl: fakeToken({ access_token: 'new', refresh_token: 'rt2', expires_in: 100 }, calls), save: x => saved.push(x) });
  assert.deepEqual(calls[0].params, { grant_type: 'refresh_token', refresh_token: 'rt1', client_id: 'c1', resource: 'https://api.example/mcp' });
  assert.equal(s.accessToken, 'new');
  assert.equal(s.refreshToken, 'rt2');
  assert.equal(s.expiresAt, 1_000_000 - 30_000 + 100_000);
  assert.deepEqual(saved, [s]);
});

test('force refreshes a valid token (after a 401), and a non-rotating server keeps the old refresh token', async () => {
  const calls = [];
  const s = await fresh(session, { now: 0, force: true, fetchImpl: fakeToken({ access_token: 'new', expires_in: 10 }, calls), save: () => {} });
  assert.equal(calls.length, 1);
  assert.equal(s.refreshToken, 'rt1');
});

test('no refresh token means sign in again', async () => {
  await assert.rejects(fresh({ ...session, refreshToken: null }, { now: 2_000_000, save: () => {} }), /reppy login/);
});

test('a refused refresh surfaces the status', async () => {
  const fetchImpl = async () => new Response('{"error":"invalid_grant"}', { status: 400 });
  await assert.rejects(fresh(session, { now: 2_000_000, fetchImpl, save: () => {} }), /400.*invalid_grant/);
});
