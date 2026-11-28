import jwt from 'jsonwebtoken';
import crypto from 'crypto';
import { getEnv } from '@/config';

export interface JwtPayload {
  sub: string;        // user ID
  type: 'platform' | 'staff' | 'client';
  role?: string;      // for staff: orgadmin, manager, worker
  org_id?: string;    // for staff and client
  branch_id?: string; // for staff
  // 'access' or 'refresh'. Both are signed with the same secret, so without
  // this a 30-day refresh token also worked as an access token.
  typ?: 'access' | 'refresh';
  jti?: string;
}

/** Only the identity fields, so a decoded token can be re-signed safely. */
function claims(p: JwtPayload) {
  return { sub: p.sub, type: p.type, role: p.role, org_id: p.org_id, branch_id: p.branch_id };
}

export function signAccessToken(payload: JwtPayload): string {
  const env = getEnv();
  return jwt.sign({ ...claims(payload), typ: 'access' }, env.JWT_SECRET, { expiresIn: env.JWT_ACCESS_TTL as any });
}

/**
 * A refresh token presented where an access token belongs. Tokens signed
 * before `typ` existed still carry `jti` only on refresh tokens, so that
 * tells them apart too.
 */
export function isRefreshToken(p: JwtPayload): boolean {
  return p.typ === 'refresh' || (!p.typ && !!p.jti);
}

export function signRefreshToken(payload: JwtPayload): string {
  const env = getEnv();
  // `jti` makes every refresh token unique. JWT's own `iat` claim has
  // one-second resolution, so two tokens signed for the same user within the
  // same second came out byte-identical — and refresh_tokens.token_hash is
  // UNIQUE, so the second insert failed with 23505. That bit any flow issuing
  // a token twice in quick succession (changing a password, or logging in
  // again immediately after).
  return jwt.sign(
    { ...claims(payload), typ: 'refresh', jti: crypto.randomUUID() },
    env.JWT_SECRET,
    { expiresIn: env.JWT_REFRESH_TTL as any }
  );
}

export function verifyToken(token: string): JwtPayload {
  const env = getEnv();
  return jwt.verify(token, env.JWT_SECRET) as JwtPayload;
}
