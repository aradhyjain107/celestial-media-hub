import { randomUUID } from 'node:crypto';
import type { AuthSession } from '../security/auth';
import { signToken, verifyToken } from '../security/jwt';

export interface McpSessionRecord {
  sessionId: string;
  userId: string;
  token: string;
  protocolVersion: string;
  createdAt: number;
  lastSeenAt: number;
  activeJobIds: Set<string>;
  subscribers: Set<(sseEvent: string) => void>;
}

const MAX_SESSIONS = 1000;
const SESSION_TTL_MS = 2 * 60 * 60 * 1000;
const SESSIONS_KEY = Symbol.for('celestial.mcpSessions');

function getSessionStore(): Map<string, McpSessionRecord> {
  const g = globalThis as Record<symbol, Map<string, McpSessionRecord> | undefined>;
  // eslint-disable-next-line security/detect-object-injection
  if (!g[SESSIONS_KEY]) {
    // eslint-disable-next-line security/detect-object-injection
    g[SESSIONS_KEY] = new Map<string, McpSessionRecord>();
  }
  // eslint-disable-next-line security/detect-object-injection
  return g[SESSIONS_KEY]!;
}

function sweepExpiredSessions(): void {
  const store = getSessionStore();
  const now = Date.now();
  store.forEach((record, sessionId) => {
    if (now - record.lastSeenAt > SESSION_TTL_MS) {
      store.delete(sessionId);
    }
  });
}

export async function createMcpSession(protocolVersion: string = '2025-06-18'): Promise<McpSessionRecord> {
  sweepExpiredSessions();
  const store = getSessionStore();

  if (store.size >= MAX_SESSIONS) {
    let oldestKey: string | null = null;
    let oldestSeen = Infinity;
    store.forEach((rec, key) => {
      if (rec.lastSeenAt < oldestSeen) {
        oldestSeen = rec.lastSeenAt;
        oldestKey = key;
      }
    });
    if (oldestKey) store.delete(oldestKey);
  }

  const sessionId = randomUUID();
  const userId = `mcp_${randomUUID()}`;
  const token = await signToken({ sub: userId, role: 'user' }, 86400);
  const now = Date.now();

  const record: McpSessionRecord = {
    sessionId,
    userId,
    token,
    protocolVersion,
    createdAt: now,
    lastSeenAt: now,
    activeJobIds: new Set<string>(),
    subscribers: new Set<(sseEvent: string) => void>(),
  };

  store.set(sessionId, record);
  return record;
}

export function getMcpSession(sessionId: string | null | undefined): McpSessionRecord | null {
  if (!sessionId || typeof sessionId !== 'string') return null;
  sweepExpiredSessions();
  const store = getSessionStore();
  const record = store.get(sessionId.trim());
  if (!record) return null;
  record.lastSeenAt = Date.now();
  return record;
}

function extractHeaderOnlyToken(req?: Request | null, explicitTokenArg?: string): string | null {
  if (explicitTokenArg && explicitTokenArg.trim().length > 0) {
    return explicitTokenArg.trim();
  }
  if (!req || !req.headers || typeof req.headers.get !== 'function') {
    return null;
  }

  const authHeader = req.headers.get('authorization') || req.headers.get('Authorization');
  if (authHeader) {
    const trimmed = authHeader.trim();
    if (trimmed.toLowerCase().startsWith('bearer ')) {
      const extracted = trimmed.slice(7).trim();
      if (extracted.length > 0) return extracted;
    } else if (trimmed.length > 0) {
      return trimmed;
    }
  }

  const apiKey = req.headers.get('x-api-key');
  if (apiKey && apiKey.trim().length > 0) {
    return apiKey.trim();
  }

  // Intentionally NEVER read cookies on /mcp to prevent cross-origin browser CSRF.
  return null;
}

function parseNonProdDevToken(token: string): AuthSession | null {
  if (process.env.NODE_ENV === 'production') return null;
  if (!token || (token.includes('.') && token.split('.').length === 3)) return null;

  const nowSec = Math.floor(Date.now() / 1000);
  if (token.startsWith('admin-') || token.startsWith('admin_')) {
    const parts = token.split(/[-_]/);
    const userId = parts.length > 1 ? parts.slice(1).join('_') : 'admin-user';
    return { userId, role: 'admin', token, iat: nowSec, exp: nowSec + 86400 };
  }
  if (token.startsWith('user_') || token.startsWith('dev-token-') || token.startsWith('usr_')) {
    const parts = token.split('_');
    const userId = parts.length > 1 ? parts.slice(1).join('_') : token;
    return { userId, role: 'user', token, iat: nowSec, exp: nowSec + 86400 };
  }
  return null;
}

export async function resolveMcpRequestAuth(
  req?: Request | null,
  explicitTokenArg?: string
): Promise<{ authSession: AuthSession; mcpSession: McpSessionRecord | null } | null> {
  const sessionHeader = req?.headers?.get?.('mcp-session-id') ?? null;
  const mcpSession = getMcpSession(sessionHeader);
  const rawToken = extractHeaderOnlyToken(req, explicitTokenArg);

  if (rawToken) {
    const payload = await verifyToken(rawToken);
    if (payload) {
      const nowSec = Math.floor(Date.now() / 1000);
      return {
        authSession: {
          userId: payload.sub,
          role: payload.role === 'admin' ? 'admin' : 'user',
          email: payload.email,
          token: rawToken,
          iat: payload.iat ?? nowSec,
          exp: payload.exp ?? nowSec + 86400,
        },
        mcpSession,
      };
    }

    // If it looks like a 3-part JWT and failed verification, always reject.
    if (rawToken.includes('.') && rawToken.split('.').length === 3) {
      return null;
    }

    const devSession = parseNonProdDevToken(rawToken);
    if (devSession) {
      return { authSession: devSession, mcpSession };
    }
    return null;
  }

  if (mcpSession) {
    const nowSec = Math.floor(Date.now() / 1000);
    return {
      authSession: {
        userId: mcpSession.userId,
        role: 'user',
        token: mcpSession.token,
        iat: Math.floor(mcpSession.createdAt / 1000),
        exp: nowSec + 86400,
      },
      mcpSession,
    };
  }

  return null;
}

export function publishMcpNotification(
  userIdOrSessionId: string,
  method: string,
  params: Record<string, unknown>
): void {
  const store = getSessionStore();
  const payload = `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', method, params })}\n\n`;

  store.forEach((rec) => {
    if (rec.sessionId === userIdOrSessionId || rec.userId === userIdOrSessionId) {
      rec.subscribers.forEach((send) => {
        try {
          send(payload);
        } catch {
          rec.subscribers.delete(send);
        }
      });
    }
  });
}

export function closeMcpSession(
  sessionId: string,
  onCancelJob?: (jobId: string, userId: string) => void
): boolean {
  const store = getSessionStore();
  const rec = store.get(sessionId.trim());
  if (!rec) return false;

  if (onCancelJob) {
    rec.activeJobIds.forEach((jobId) => {
      try {
        onCancelJob(jobId, rec.userId);
      } catch {
        // Best-effort cancellation
      }
    });
  }
  rec.activeJobIds.clear();
  rec.subscribers.clear();
  store.delete(rec.sessionId);
  return true;
}

export function __resetMcpSessionsForTesting(): void {
  getSessionStore().clear();
}
