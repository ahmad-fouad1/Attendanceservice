import * as oidc from 'openid-client';
import type { AppConfig } from '../config.js';
import { ConfigError, validateServiceUrl } from '../config.js';
import { RequestError } from '../errors.js';

export type AttendancePermission = 'attendance.read' | 'attendance.export';
export interface AttendanceUser {
  id: string;
  name: string;
  role: 'ADMIN';
  permissions: AttendancePermission[];
}

export async function discoverOidc(config: AppConfig): Promise<oidc.Configuration> {
  const production = config.nodeEnv === 'production';
  const client = await oidc.discovery(
    new URL(config.oidcIssuer), config.oidcClientId,
    { client_secret: config.oidcClientSecret, token_endpoint_auth_method: 'client_secret_basic', response_types: ['code'] },
    oidc.ClientSecretBasic(config.oidcClientSecret),
    {
      timeout: 10,
      execute: production ? [oidc.enableNonRepudiationChecks] : [oidc.allowInsecureRequests, oidc.enableNonRepudiationChecks],
      [oidc.customFetch]: async (input, init) => {
        // Also guard discovered endpoints and JWKS requests; never follow redirects to unvalidated URLs.
        validateServiceUrl(String(input), production, 'OIDC endpoint');
        const { body, ...rest } = init;
        return fetch(input, { ...rest, ...(body === undefined ? {} : { body }), redirect: 'error' });
      },
    },
  );
  const metadata = client.serverMetadata();
  if (metadata.issuer !== config.oidcIssuer) throw new ConfigError('OIDC discovery issuer must exactly match OIDC_ISSUER.');
  for (const field of ['authorization_endpoint', 'token_endpoint', 'userinfo_endpoint', 'jwks_uri', 'end_session_endpoint'] as const) {
    const value = metadata[field];
    if (typeof value !== 'string' || !value) throw new ConfigError(`OIDC discovery requires ${field}.`);
    validateServiceUrl(value, production, `OIDC ${field}`);
  }
  if (!metadata.response_types_supported?.includes('code')
    || (metadata.code_challenge_methods_supported && !metadata.code_challenge_methods_supported.includes('S256'))
    || (metadata.token_endpoint_auth_methods_supported && !metadata.token_endpoint_auth_methods_supported.includes('client_secret_basic'))) {
    throw new ConfigError('OIDC provider must support Authorization Code, S256 PKCE, and ClientSecretBasic.');
  }
  return client;
}

function responseStatus(error: unknown): number | undefined {
  let current = error;
  for (let depth = 0; depth < 5 && typeof current === 'object' && current !== null; depth++) {
    if (current instanceof Response) return current.status;
    if ('status' in current && typeof current.status === 'number') return current.status;
    if ('response' in current && current.response instanceof Response) return current.response.status;
    current = 'cause' in current ? current.cause : undefined;
  }
  return undefined;
}

export function providerError(error: unknown, callback = false): RequestError {
  const status = responseStatus(error);
  if (status !== undefined && (status >= 500 || status === 429)) {
    return new RequestError(503, 'IDENTITY_PROVIDER_UNAVAILABLE', 'The identity provider could not verify this request. Retry later.');
  }
  if (status === 401 || status === 403
    || (error instanceof oidc.ResponseBodyError && ['invalid_token', 'invalid_grant'].includes(error.error))) {
    return new RequestError(401, 'UNAUTHORIZED', 'The provider refused the credential. Sign in again.');
  }
  if (callback && (error instanceof oidc.AuthorizationResponseError
    || (error instanceof oidc.ClientError && [
      'OAUTH_INVALID_RESPONSE', 'OAUTH_JWT_CLAIM_COMPARISON_FAILED', 'OAUTH_JSON_ATTRIBUTE_COMPARISON_FAILED',
      'OAUTH_JWT_TIMESTAMP_CHECK_FAILED', 'OAUTH_KEY_SELECTION_FAILED', 'OAUTH_INVALID_SIGNATURE',
    ].includes(error.code ?? '')))) {
    return new RequestError(401, 'INVALID_AUTH_RESPONSE', 'The authorization response could not be verified.');
  }
  if (!callback && error instanceof oidc.ClientError
    && error.code === 'OAUTH_JSON_ATTRIBUTE_COMPARISON_FAILED') {
    return new RequestError(401, 'UNAUTHORIZED', 'The provider subject does not match the session.');
  }
  return new RequestError(503, 'IDENTITY_PROVIDER_UNAVAILABLE', 'The identity provider could not verify this request. Retry later.');
}

export async function verifiedUser(client: oidc.Configuration, accessToken: string, subject: string): Promise<AttendanceUser> {
  let claims: Awaited<ReturnType<typeof oidc.fetchUserInfo>>;
  try { claims = await oidc.fetchUserInfo(client, accessToken, subject); }
  catch (error) { throw providerError(error); }
  if (claims.sub !== subject) throw new RequestError(401, 'UNAUTHORIZED', 'The provider subject does not match the session.');
  // ACTIVE is enforced by the provider refusing UserInfo for disabled users/revoked tokens.
  if ((claims.status !== undefined && claims.status !== 'ACTIVE') || claims.active === false) {
    throw new RequestError(401, 'UNAUTHORIZED', 'The provider refused this user.');
  }
  if (claims.role !== 'ADMIN') throw new RequestError(403, 'FORBIDDEN', 'An ADMIN account is required.');
  if (typeof claims.name !== 'string' || !claims.name.trim() || !Array.isArray(claims.permissions)
    || !claims.permissions.every((permission) => typeof permission === 'string')) {
    throw new RequestError(503, 'INVALID_USERINFO', 'The provider returned an invalid user profile.');
  }
  const suppliedPermissions = claims.permissions;
  const permissions = (['attendance.read', 'attendance.export'] as const).filter((permission) => suppliedPermissions.includes(permission));
  return { id: subject, name: claims.name, role: 'ADMIN', permissions };
}

export function requirePermissions(user: AttendanceUser, permissions: readonly AttendancePermission[]): void {
  if (user.role !== 'ADMIN' || permissions.some((permission) => !user.permissions.includes(permission))) {
    throw new RequestError(403, 'FORBIDDEN', 'The account does not have the required attendance permission.');
  }
}
