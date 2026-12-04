import {
  createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign, verify,
  type JsonWebKey, type KeyObject,
} from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { writeDocuments, type Home } from 'hostlet/sdk';

const DAY_MS = 86_400_000;
/** Lifetime of each generated Ed25519 signing key version (180 days). */
export const MCP_KEY_TTL_MS = 180 * DAY_MS;
/** Rotate to a fresh signing key this long before the current key expires (30 days). */
export const MCP_KEY_ROTATE_BEFORE_MS = 30 * DAY_MS;
/** Lifetime of each signed MCP bearer token (30 days, capped at its signing key's expiry). */
export const MCP_TOKEN_TTL_MS = 30 * DAY_MS;
/** Refresh cached in-process tokens when less than 15 days remain so sessions never hit expiry mid-flight. */
export const MCP_TOKEN_REFRESH_MARGIN_MS = 15 * DAY_MS;

const TOKEN_PREFIX = 'hlm1';
const KEYRING_PATH = ['secrets', 'mcp-signing.json'] as const;

export interface SigningKeyRecord {
  kid: string;
  alg: 'Ed25519';
  createdAt: number;
  expiresAt: number;
  jwk: JsonWebKey;
}

export interface SigningKeyringFile {
  current: SigningKeyRecord;
  previous?: SigningKeyRecord;
}

interface LoadedKey {
  record: SigningKeyRecord;
  privateKey: KeyObject;
  publicKey: KeyObject;
}

export interface McpTokenPayload {
  topicId: string;
  memberId: string;
  kid: string;
  iat: number;
  exp: number;
  jti: string;
}

export interface IssuedMcpToken extends McpTokenPayload {
  token: string;
}

export type McpTokenVerifyResult =
  | { ok: true; payload: McpTokenPayload }
  | { ok: false; reason: 'invalid' | 'expired' };

export interface McpTokenAuthority {
  /** Ensure the active key exists and has at least the rotation overlap window remaining. */
  ensureFresh(): SigningKeyRecord;
  /** Sign a persistent MCP bearer token using the current key version. */
  issue(topicId: string, memberId: string): IssuedMcpToken;
  /** Whether a cached token is still backed by the current key and outside the refresh margin. */
  isCurrent(issued: IssuedMcpToken): boolean;
  /** Verify a bearer token against current first, then previous. */
  verify(token: string): McpTokenVerifyResult;
  /** Read-only metadata of the loaded key versions (never exposes key material). */
  versions(): { current: Pick<SigningKeyRecord, 'kid' | 'alg' | 'createdAt' | 'expiresAt'>; previous?: Pick<SigningKeyRecord, 'kid' | 'alg' | 'createdAt' | 'expiresAt'> };
}

function generateKey(now: number): LoadedKey {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const record: SigningKeyRecord = {
    kid: `k_${randomBytes(8).toString('hex')}`,
    alg: 'Ed25519',
    createdAt: now,
    expiresAt: now + MCP_KEY_TTL_MS,
    jwk: privateKey.export({ format: 'jwk' }),
  };
  return { record, privateKey, publicKey };
}

function parseKeyRecord(raw: unknown, label: string): LoadedKey {
  if (!raw || typeof raw !== 'object') throw new Error(`MCP 签名密钥无效（${label}）`);
  const record = raw as Partial<SigningKeyRecord>;
  if (typeof record.kid !== 'string' || !record.kid
    || record.alg !== 'Ed25519'
    || typeof record.createdAt !== 'number' || !Number.isFinite(record.createdAt)
    || typeof record.expiresAt !== 'number' || !Number.isFinite(record.expiresAt)
    || !record.jwk || typeof record.jwk !== 'object') {
    throw new Error(`MCP 签名密钥格式无效（${label}）`);
  }
  const privateKey = createPrivateKey({ key: record.jwk, format: 'jwk' });
  if (privateKey.asymmetricKeyType !== 'ed25519') throw new Error(`MCP 签名密钥算法不匹配（${label}）`);
  const publicKey = createPublicKey(privateKey);
  return {
    record: {
      kid: record.kid,
      alg: 'Ed25519',
      createdAt: record.createdAt,
      expiresAt: record.expiresAt,
      jwk: record.jwk,
    },
    privateKey,
    publicKey,
  };
}

function decodePayload(encoded: string): McpTokenPayload | undefined {
  if (!encoded || !/^[A-Za-z0-9_-]+$/.test(encoded)) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object') return undefined;
  const p = parsed as Partial<McpTokenPayload>;
  if (typeof p.topicId !== 'string' || !p.topicId
    || typeof p.memberId !== 'string' || !p.memberId
    || typeof p.kid !== 'string' || !p.kid
    || typeof p.iat !== 'number' || !Number.isFinite(p.iat)
    || typeof p.exp !== 'number' || !Number.isFinite(p.exp)
    || typeof p.jti !== 'string' || !p.jti) {
    return undefined;
  }
  return { topicId: p.topicId, memberId: p.memberId, kid: p.kid, iat: p.iat, exp: p.exp, jti: p.jti };
}

/**
 * Native Ed25519 signing authority for platform MCP bearer tokens.
 * Keeps at most two key versions (`current` + `previous`) in `secrets/mcp-signing.json` with 0600 / Windows private ACL.
 */
export function createMcpTokenAuthority(home: Home, opts?: { now?: () => number }): McpTokenAuthority {
  const now = opts?.now ?? (() => Date.now());
  const file = home.path(...KEYRING_PATH);
  let current: LoadedKey;
  let previous: LoadedKey | undefined;

  const save = (nextCurrent: LoadedKey, nextPrevious: LoadedKey | undefined) => {
    const doc: SigningKeyringFile = {
      current: nextCurrent.record,
      ...(nextPrevious ? { previous: nextPrevious.record } : {}),
    };
    writeDocuments(home, [{ path: file, value: doc, mode: 0o600 }]);
  };

  const rotateIfNeeded = () => {
    const at = now();
    if (at >= current.record.expiresAt - MCP_KEY_ROTATE_BEFORE_MS) {
      const nextPrevious = current.record.expiresAt > at ? current : undefined;
      const nextCurrent = generateKey(at);
      save(nextCurrent, nextPrevious);
      current = nextCurrent;
      previous = nextPrevious;
    } else if (previous && previous.record.expiresAt <= at) {
      save(current, undefined);
      previous = undefined;
    }
  };

  if (existsSync(file)) {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<SigningKeyringFile>;
    current = parseKeyRecord(parsed?.current, 'current');
    previous = parsed?.previous ? parseKeyRecord(parsed.previous, 'previous') : undefined;
    rotateIfNeeded();
  } else {
    const initial = generateKey(now());
    save(initial, undefined);
    current = initial;
    previous = undefined;
  }

  return {
    ensureFresh() {
      rotateIfNeeded();
      return current.record;
    },
    issue(topicId, memberId) {
      rotateIfNeeded();
      const iat = now();
      const exp = Math.min(iat + MCP_TOKEN_TTL_MS, current.record.expiresAt);
      const payload: McpTokenPayload = {
        topicId,
        memberId,
        kid: current.record.kid,
        iat,
        exp,
        jti: randomBytes(6).toString('base64url'),
      };
      const body = `${TOKEN_PREFIX}.${Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')}`;
      const signature = sign(null, Buffer.from(body, 'utf8'), current.privateKey).toString('base64url');
      return { ...payload, token: `${body}.${signature}` };
    },
    isCurrent(issued) {
      rotateIfNeeded();
      return issued.kid === current.record.kid && issued.exp - now() > MCP_TOKEN_REFRESH_MARGIN_MS;
    },
    verify(token) {
      if (!token.startsWith(`${TOKEN_PREFIX}.`)) return { ok: false, reason: 'invalid' };
      const parts = token.split('.');
      if (parts.length !== 3 || parts[0] !== TOKEN_PREFIX || !parts[1] || !parts[2]) return { ok: false, reason: 'invalid' };
      const payload = decodePayload(parts[1]);
      if (!payload) return { ok: false, reason: 'invalid' };
      if (!/^[A-Za-z0-9_-]+$/.test(parts[2])) return { ok: false, reason: 'invalid' };
      const signature = Buffer.from(parts[2], 'base64url');
      if (signature.length !== 64 || signature.toString('base64url') !== parts[2]) return { ok: false, reason: 'invalid' };
      const signingInput = Buffer.from(`${parts[0]}.${parts[1]}`, 'utf8');
      const at = now();
      // Always verify with the current version first, then fall back to the previous version.
      for (const candidate of previous ? [current, previous] : [current]) {
        if (candidate.record.kid !== payload.kid) continue;
        if (!verify(null, signingInput, candidate.publicKey, signature)) continue;
        if (candidate.record.expiresAt <= at || payload.exp <= at) return { ok: false, reason: 'expired' };
        return { ok: true, payload };
      }
      return { ok: false, reason: 'invalid' };
    },
    versions() {
      const meta = ({ kid, alg, createdAt, expiresAt }: SigningKeyRecord) => ({ kid, alg, createdAt, expiresAt });
      return {
        current: meta(current.record),
        ...(previous ? { previous: meta(previous.record) } : {}),
      };
    },
  };
}
