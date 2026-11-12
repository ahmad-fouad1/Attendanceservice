import express from 'express';
import type { ErrorRequestHandler } from 'express';
import * as oidc from 'openid-client';
import { RequestError } from '../errors.js';
import { providerError, requirePermissions, verifiedUser } from '../services/oidc.service.js';
import {
  authenticateHuman, cookieSettings, decryptToken, deleteSession, encryptToken, hashId, randomId, readCookie,
} from '../services/session.service.js';
import type { HumanLocals, HumanOptions } from '../services/session.service.js';

function requestQuery(originalUrl: string): URLSearchParams {
  return new URLSearchParams(originalUrl.includes('?') ? originalUrl.slice(originalUrl.indexOf('?') + 1) : '');
}

export function createAuthRouter(options: HumanOptions): express.Router {
  const { db, config, oidc: client } = options;
  const router = express.Router();
  const cookies = cookieSettings(config);
  const callbackUrl = new URL('/api/v1/auth/callback', config.apiBaseUrl).href;

  router.get('/login', async (req, res) => {
    const query = requestQuery(req.originalUrl);
    if ([...query.keys()].some((key) => key !== 'returnTo') || query.getAll('returnTo').length > 1) {
      throw new RequestError(400, 'INVALID_QUERY', 'Only one returnTo parameter is allowed.');
    }
    const returnTo = query.get('returnTo') ?? '/';
    if (returnTo !== '/') throw new RequestError(400, 'INVALID_RETURN_TO', 'returnTo must be the allowlisted relative path /.');
    const now = new Date();
    await db.authTransaction.deleteMany({ where: { expiresAt: { lte: now } } });
    await db.session.deleteMany({ where: { expiresAt: { lte: now } } });
    const previous = readCookie(req, cookies.transaction);
    if (previous) await db.authTransaction.deleteMany({ where: { idHash: hashId(previous) } });
    const id = randomId();
    const state = oidc.randomState();
    const nonce = oidc.randomNonce();
    const codeVerifier = oidc.randomPKCECodeVerifier();
    const challenge = await oidc.calculatePKCECodeChallenge(codeVerifier);
    const authorizationUrl = oidc.buildAuthorizationUrl(client, {
      redirect_uri: callbackUrl, response_type: 'code', scope: 'openid profile attendance',
      state, nonce, code_challenge: challenge, code_challenge_method: 'S256',
    });
    await db.authTransaction.create({ data: {
      idHash: hashId(id), state, nonce, codeVerifier, returnTo,
      expiresAt: new Date(now.getTime() + 10 * 60 * 1000),
    } });
    res.cookie(cookies.transaction, id, { ...cookies.options, maxAge: 10 * 60 * 1000 });
    res.redirect(302, authorizationUrl.href);
  });

  router.get('/callback', async (req, res) => {
    const id = readCookie(req, cookies.transaction);
    res.clearCookie(cookies.transaction, cookies.options);
    if (!id) throw new RequestError(401, 'INVALID_AUTH_TRANSACTION', 'The login transaction is missing or invalid.');
    const idHash = hashId(id);
    const transaction = await db.authTransaction.findUnique({ where: { idHash } });
    const now = new Date();
    // The conditional delete is atomic. Exactly one concurrent callback can redeem this transaction.
    const consumed = await db.authTransaction.deleteMany({ where: { idHash, expiresAt: { gt: now } } });
    if (!transaction || transaction.expiresAt <= now || consumed.count !== 1 || transaction.returnTo !== '/') {
      throw new RequestError(401, 'INVALID_AUTH_TRANSACTION', 'The login transaction has expired or was already used.');
    }
    const query = requestQuery(req.originalUrl);
    const allowed = ['code', 'state', 'iss', 'error', 'error_description', 'error_uri', 'session_state'];
    if ([...query.keys()].some((key) => !allowed.includes(key) || query.getAll(key).length !== 1)) {
      throw new RequestError(400, 'INVALID_AUTH_RESPONSE', 'The authorization response contains duplicate or unknown parameters.');
    }
    const issuer = query.get('iss');
    if ((issuer !== null && issuer !== config.oidcIssuer)
      || (client.serverMetadata().authorization_response_iss_parameter_supported === true && issuer === null)) {
      throw new RequestError(401, 'INVALID_AUTH_RESPONSE', 'The authorization response issuer is missing or incorrect.');
    }
    const currentUrl = new URL(callbackUrl);
    currentUrl.search = query.toString();
    let tokens: Awaited<ReturnType<typeof oidc.authorizationCodeGrant>>;
    try {
      tokens = await oidc.authorizationCodeGrant(client, currentUrl, {
        pkceCodeVerifier: transaction.codeVerifier, expectedState: transaction.state,
        expectedNonce: transaction.nonce, idTokenExpected: true,
      });
    } catch (error) { throw providerError(error, true); }
    const claims = tokens.claims();
    const expiresIn = tokens.expiresIn();
    if (!claims || claims.iss !== config.oidcIssuer || !claims.sub || !tokens.id_token
      || !tokens.access_token || tokens.token_type.toLowerCase() !== 'bearer'
      || expiresIn === undefined || !Number.isFinite(expiresIn) || expiresIn <= 0) {
      throw new RequestError(401, 'INVALID_AUTH_RESPONSE', 'The provider must return verified ID/access tokens with a positive expires_in.');
    }
    const expiresAt = new Date(Date.now() + Math.floor(expiresIn * 1000));
    requirePermissions(await verifiedUser(client, tokens.access_token, claims.sub), ['attendance.read', 'attendance.export']);
    if (!Number.isFinite(expiresAt.getTime()) || expiresAt.getTime() <= Date.now()) {
      throw new RequestError(401, 'INVALID_AUTH_RESPONSE', 'The token expiry is invalid or the token has expired.');
    }
    const sessionId = randomId();
    const sessionHash = hashId(sessionId);
    const previous = readCookie(req, cookies.session);
    if (previous) await deleteSession(db, config, res, hashId(previous));
    await db.session.create({ data: {
      idHash: sessionHash, subject: claims.sub, expiresAt,
      encryptedAccessToken: encryptToken(tokens.access_token, config.sessionEncryptionKey, `${sessionHash}:access`),
      encryptedIdToken: encryptToken(tokens.id_token, config.sessionEncryptionKey, `${sessionHash}:id`),
    } });
    // Deliberately a browser-session cookie: server expiry comes only from the access token, with no refresh flow.
    res.cookie(cookies.session, sessionId, cookies.options);
    res.redirect(302, new URL(transaction.returnTo, config.frontendUrl).href);
  });

  router.get('/session', authenticateHuman(options, ['attendance.read', 'attendance.export']), (req, res) => {
    const { user } = res.locals as HumanLocals;
    res.json({ ok: true, user: { ...user, permissions: ['attendance.read', 'attendance.export'] } });
  });

  router.post('/logout', async (req, res) => {
    if (req.get('origin') !== config.frontendUrl) throw new RequestError(403, 'INVALID_ORIGIN', 'Logout requires the frontend Origin header.');
    const id = readCookie(req, cookies.session);
    const idHash = id ? hashId(id) : undefined;
    const session = idHash ? await db.session.findUnique({ where: { idHash } }) : null;
    let idToken: string | undefined;
    if (session) {
      try { idToken = decryptToken(session.encryptedIdToken, config.sessionEncryptionKey, `${session.idHash}:id`); }
      catch { idToken = undefined; }
    }
    // Local logout must work even when the provider is unavailable or the account was revoked.
    await deleteSession(db, config, res, idHash);
    const transactionId = readCookie(req, cookies.transaction);
    if (transactionId) await db.authTransaction.deleteMany({ where: { idHash: hashId(transactionId) } });
    res.clearCookie(cookies.transaction, cookies.options);
    const returnUrl = new URL('/?loggedOut=1', config.frontendUrl).href;
    const logoutUrl = idToken ? oidc.buildEndSessionUrl(client, {
      id_token_hint: idToken, client_id: config.oidcClientId, post_logout_redirect_uri: returnUrl,
    }).href : returnUrl;
    res.json({ ok: true, logoutUrl });
  });
  const callbackError: ErrorRequestHandler = (error: unknown, req, res, next) => {
    if (req.path !== '/callback' || !(error instanceof RequestError)) return next(error);
    const returnUrl = new URL('/', config.frontendUrl);
    returnUrl.searchParams.set('authError', error.status === 403 ? 'forbidden' : 'failed');
    res.redirect(302, returnUrl.href);
  };
  router.use(callbackError);
  return router;
}
