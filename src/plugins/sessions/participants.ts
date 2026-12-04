import { OWNER_ID } from 'hostlet/sdk';
import type { ContextMark, InstanceInfo, Runtime, SessionEndReason, TurnSummary, Usage } from 'hostlet/sdk';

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
  enabled: boolean;
  eligible: boolean;
  removed?: boolean;
  sessionId: string | null;
  adopted: boolean;
  instance: Pick<InstanceInfo, 'adapter' | 'pid' | 'startedAt' | 'lastUsedAt' | 'busy' | 'canAppend'> | null;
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

export function topicParticipants(runtime: Runtime, topicId: string): TopicParticipant[] {
  const a2a = runtime.get('a2a');
  const instances = runtime.get('instances');
  const members = runtime.get('members');
  const liveTurns = new Map(a2a.live(topicId).map((turn) => [turn.memberId, turn]));
  const sessions = new Map(instances.topicSessions(topicId).map((s) => [s.memberId, s]));
  const ends = new Map(instances.sessionEnds(topicId).map((end) => [`${end.memberId}\0${end.sessionId}`, end.reason]));
  const history = new Map<string, { latest: TurnSummary; groups: Map<string | null, ParticipantSession>; usage: Usage | null }>();
  for (const { memberId, turn, usage } of a2a.turnSummaries(topicId)) {
    let saved = history.get(memberId);
    if (!saved) {
      saved = { latest: turn, groups: new Map(), usage: null };
      history.set(memberId, saved);
    }
    const current = sessions.get(memberId)?.sessionId;
    const sessionId = turn.sessionId || (turn.id === liveTurns.get(memberId)?.turnId ? current : null) || null;
    if (current && current === turn.sessionId) saved.usage ??= usage;
    const lastAt = Math.max(turn.startedAt, turn.endedAt ?? 0);
    const group = saved.groups.get(sessionId);
    if (group) {
      group.turnCount++;
      group.firstAt = turn.startedAt;
      group.lastAt = Math.max(group.lastAt, lastAt);
    } else {
      const kind = sessionId === null ? 'unknown' : sessionId === current ? 'current' : 'previous';
      const reason = kind === 'previous' && sessionId !== null ? ends.get(`${memberId}\0${sessionId}`) : undefined;
      saved.groups.set(sessionId, { sessionId, kind, ...(reason ? { reason } : {}), turnCount: 1, firstAt: turn.startedAt, lastAt });
    }
  }
  const unread = new Map<string, number>();
  for (const { memberId } of a2a.pending({ topicId })) unread.set(memberId, (unread.get(memberId) ?? 0) + 1);
  const ids = new Set([...liveTurns.keys(), ...sessions.keys(), ...history.keys()]);
  // The channel survives an index rebuild. Keep its repliers even after new sessions and turns are recorded.
  for (const memberId of runtime.get('messages').repliers(topicId)) ids.add(memberId);
  ids.delete(OWNER_ID);
  const participants = [...ids].map((memberId): TopicParticipant => {
    const member = members.get(memberId);
    const live = liveTurns.get(memberId);
    const session = sessions.get(memberId);
    const saved = history.get(memberId);
    const current = session?.instance;
    const sessionId = session?.sessionId ?? null;
    const enabled = member?.enabled === true;
    const lastTurn = saved?.latest ?? null;
    const memberSessions = [...(saved?.groups.values() ?? [])];
    if (session?.sessionId && !memberSessions.some((s) => s.kind === 'current')) {
      memberSessions.push({
        sessionId: session.sessionId, kind: 'current', turnCount: 0,
        firstAt: session.updatedAt, lastAt: session.updatedAt,
      });
    }
    memberSessions.sort((a, b) => sessionOrder[a.kind] - sessionOrder[b.kind] || b.lastAt - a.lastAt || b.firstAt - a.firstAt
      || Buffer.compare(Buffer.from(a.sessionId ?? ''), Buffer.from(b.sessionId ?? '')));
    const state = live || current?.busy ? 'running' : current ? 'idle' : session?.sealed ? 'sealed' : 'ended';
    let usage: Usage | null = null;
    if (sessionId) {
      const context = current?.sessionId === sessionId ? current.context : undefined;
      usage = live?.usage
        ?? saved?.usage
        ?? (context ? { contextUsed: context.used, contextSize: context.size } : null);
    }
    return {
      memberId, state, enabled, eligible: enabled && a2a.worksIn(topicId, memberId), ...(!member ? { removed: true } : {}),
      sessionId, adopted: session?.adopted ?? false,
      instance: current ? {
        adapter: current.adapter, ...(current.pid !== undefined ? { pid: current.pid } : {}),
        startedAt: current.startedAt, lastUsedAt: current.lastUsedAt, busy: current.busy, canAppend: current.canAppend,
      } : null,
      turnCount: memberSessions.reduce((total, s) => total + s.turnCount, 0),
      unreadCount: unread.get(memberId) ?? 0, usage, lastTurn, sessions: memberSessions,
      lastActiveAt: Math.max(lastTurn?.endedAt ?? lastTurn?.startedAt ?? 0, live?.startedAt ?? 0,
        session?.updatedAt ?? 0, current?.lastUsedAt ?? 0),
    };
  });
  return participants.sort((a, b) => participantOrder[a.state] - participantOrder[b.state]
    || b.lastActiveAt - a.lastActiveAt || a.memberId.localeCompare(b.memberId));
}
