import { OWNER_ID } from 'hostlet/sdk';
import type { ContextMark, Runtime, SessionEndReason, TurnSummary, Usage } from 'hostlet/sdk';

export type TopicParticipantState = 'running' | 'idle' | 'ended' | 'sealed';

export interface ParticipantSession {
  sessionId: string | null;
  kind: 'current' | 'previous' | 'unknown';
  reason?: SessionEndReason;
  turnCount: number;
  firstAt: number;
  lastAt: number;
}

export interface TopicParticipant {
  memberId: string;
  state: TopicParticipantState;
  /** Whether the host would hand this member a turn here now (enabled, and at work in the topic). */
  eligible: boolean;
  sessionId: string | null;
  adopted: boolean;
  turnCount: number;
  unreadCount: number;
  usage: Usage | null;
  contextMark?: ContextMark;
  lastTurn: TurnSummary | null;
  sessions: ParticipantSession[];
  lastActiveAt: number;
}

const participantOrder: Record<TopicParticipantState, number> = { running: 0, idle: 1, ended: 2, sealed: 2 };
const sessionOrder: Record<ParticipantSession['kind'], number> = { current: 0, previous: 1, unknown: 2 };

/** A topic's participants as one viewer sees them: only the turns, and the waiting messages, that viewer can see. */
export function topicParticipants(runtime: Runtime, topicId: string, viewer: string): TopicParticipant[] {
  const a2a = runtime.get('a2a');
  const instances = runtime.get('instances');
  const members = runtime.get('members');
  const history = runtime.get('messages').forMember(viewer);
  const liveTurns = new Map(a2a.live(topicId, { viewer }).map((turn) => [turn.memberId, turn]));
  const sessions = new Map(instances.topicSessions(topicId).map((s) => [s.memberId, s]));
  const ends = new Map(instances.sessionEnds(topicId).map((end) => [`${end.memberId}\0${end.sessionId}`, end.reason]));
  const currentSessions = new Map([...sessions].map(([memberId, s]) => [memberId, s.sessionId]));
  const liveTurnIds = new Map([...liveTurns].map(([memberId, turn]) => [memberId, turn.turnId]));
  const turnHistory = new Map<string, { latest: TurnSummary; groups: ParticipantSession[]; usage: Usage | null }>();
  for (const entry of a2a.participantTurnHistory(topicId, { currentSessions, liveTurns: liveTurnIds, viewer })) {
    const current = currentSessions.get(entry.memberId);
    const groups = entry.sessions.map(({ sessionId, turnCount, firstAt, lastAt }): ParticipantSession => {
      const kind = sessionId === null ? 'unknown' : sessionId === current ? 'current' : 'previous';
      const reason = kind === 'previous' && sessionId !== null ? ends.get(`${entry.memberId}\0${sessionId}`) : undefined;
      return { sessionId, kind, ...(reason ? { reason } : {}), turnCount, firstAt, lastAt };
    });
    turnHistory.set(entry.memberId, { latest: entry.latest, groups, usage: entry.usage });
  }
  const unread = new Map<string, number>();
  for (const { memberId, messageId } of a2a.pending({ topicId })) {
    if (history.get(messageId)) unread.set(memberId, (unread.get(memberId) ?? 0) + 1);
  }
  const ids = new Set([...liveTurns.keys(), ...sessions.keys(), ...turnHistory.keys()]);
  // The channel survives an index rebuild. Keep its repliers even after new sessions and turns are recorded.
  for (const memberId of runtime.get('messages').repliers(topicId)) ids.add(memberId);
  ids.delete(OWNER_ID);
  const participants = [...ids].map((memberId): TopicParticipant => {
    const member = members.get(memberId);
    const live = liveTurns.get(memberId);
    const session = sessions.get(memberId);
    const saved = turnHistory.get(memberId);
    const current = session?.instance;
    const sessionId = session?.sessionId ?? null;
    const enabled = member?.enabled === true;
    const lastTurn = saved?.latest ?? null;
    const memberSessions = [...(saved?.groups ?? [])];
    if (session?.sessionId && !memberSessions.some((s) => s.kind === 'current')) {
      memberSessions.push({
        sessionId: session.sessionId, kind: 'current', turnCount: 0,
        firstAt: session.updatedAt, lastAt: session.updatedAt,
      });
    }
    memberSessions.sort((a, b) => sessionOrder[a.kind] - sessionOrder[b.kind] || b.lastAt - a.lastAt || b.firstAt - a.firstAt
      || Buffer.compare(Buffer.from(a.sessionId ?? ''), Buffer.from(b.sessionId ?? '')));
    // Only a turn the viewer can see is running for them: a busy client with no such turn has nothing to open.
    const state = live ? 'running' : current ? 'idle' : session?.sealed ? 'sealed' : 'ended';
    let usage: Usage | null = null;
    if (sessionId) {
      const context = current?.sessionId === sessionId ? current.context : undefined;
      usage = live?.usage
        ?? saved?.usage
        ?? (context ? { contextUsed: context.used, contextSize: context.size } : null);
    }
    return {
      memberId, state, eligible: enabled && a2a.worksIn(topicId, memberId),
      sessionId, adopted: session?.adopted ?? false,
      turnCount: memberSessions.reduce((total, s) => total + s.turnCount, 0),
      unreadCount: unread.get(memberId) ?? 0, usage, lastTurn, sessions: memberSessions,
      lastActiveAt: Math.max(lastTurn?.endedAt ?? lastTurn?.startedAt ?? 0, live?.startedAt ?? 0,
        session?.updatedAt ?? 0, current?.lastUsedAt ?? 0),
    };
  });
  return participants.sort((a, b) => participantOrder[a.state] - participantOrder[b.state]
    || b.lastActiveAt - a.lastActiveAt || a.memberId.localeCompare(b.memberId));
}
