import type { Ctx, Disposer } from 'hostlet/sdk';

export const WINDOW_DAYS = 14;
export const WINDOW_MS = WINDOW_DAYS * 24 * 60 * 60 * 1000;
export const RECENT_MODEL_MS = 7 * 24 * 60 * 60 * 1000;
export const WAKEUP_COOLDOWN_MS = 24 * 60 * 60 * 1000;
export const WAKEUP_THRESHOLD = 3;
export const MAX_WAKEUP_EVIDENCE = 20;
export const EXPIRY_CHECK_MS = 60 * 60 * 1000;
export const MAX_BODY_CHARS = 200;
export const MAX_LINES = 3;
export const QUOTA_HIGH_PERCENT = 90;

export const ROLES = ['实现', '复核', '转述', '发起合入', '执行', '承接'] as const;
export type ProfileRole = typeof ROLES[number];
export type ObservationRole = ProfileRole | '需求';

export const SIGNS = ['-', '+', '·'] as const;
export type ObservationSign = typeof SIGNS[number];

export type SourceKind = 'fact' | 'judgment';

export interface ObservationMeta {
  durationMs?: number;
  replyId?: string;
  status?: string;
  configuredModel?: string;
  waitMs?: number;
  firstPassApproved?: boolean;
  reviewerTestsPassed?: boolean;
  submitted?: boolean;
  relayer?: string;
}

export interface Observation {
  id: string;
  source: string;
  at: number;
  member: string;
  model: string | null;
  client?: string | null;
  role: ObservationRole;
  kind: string;
  sign: ObservationSign;
  domain: string;
  link: string;
  note?: string;
  workId: string | null;
  judge?: { member: string; model: string | null };
  meta?: ObservationMeta;
}

export interface ProfileLine {
  text: string;
  role?: ProfileRole;
  domain?: string;
  evidence: string[];
  selfDescribed?: boolean;
  expiredAt?: number;
  reason?: string;
}

export interface ProfileLines {
  strengths: ProfileLine[];
  cautions: ProfileLine[];
  review: ProfileLine[];
}

export interface MeasuredStats {
  windowDays: number;
  computedAt: number;
  turns?: {
    total: number;
    completed: number;
    failed: number;
    canceled: number;
    failuresByClass: Record<string, number>;
    inPlaceRetries: number;
    avgDurationMs: number | null;
    modelMismatches?: number;
  };
  review?: {
    submitted: number;
    firstPassApproved: number;
    reviewerTestsPassed: number;
  };
  plans?: {
    reassigned: number;
    dropped: number;
    avgWaitMs: number | null;
    waitCount: number;
  };
}

export interface FamilyConfirmer {
  member: string;
  model: string | null;
  families: string[];
  at: number;
}

export interface PendingFamilies {
  families: string[];
  proposedBy: string;
  updatedAt: number;
  confirmers: FamilyConfirmer[];
}

export interface StoredProfileRecord {
  key: string;
  kind: 'model' | 'client';
  /** Explicitly verified family tags persisted in profiles.json and fed into the models service. */
  verifiedFamilies?: string[];
  /** Proposed family tags waiting for independent cross-family confirmation (or owner approval). */
  pendingFamilies?: PendingFamilies;
  version: number;
  updatedAt: number;
  updatedBy: string;
  updatedByModel: string | null;
  lines: ProfileLines;
}

export interface StoredProfilesBook {
  schemaVersion: 1;
  models: StoredProfileRecord[];
  clients: StoredProfileRecord[];
}

export interface ProfileRecord extends StoredProfileRecord {
  /** Effective verified families resolved across registered family resolvers (including verifiedFamilies). Model profiles only. */
  families?: string[];
  measured: MeasuredStats;
  /** Compact metadata rendered on read. */
  meta: string;
  /** One-line summary rendered on read. */
  summary: string;
  /** Full Markdown with evidence IDs, returned to members by profiles.get. */
  detail: string;
  /** Row title on the topic page: key, family, version and how many 待复核 lines are folded. */
  caption: string;
  /** Row body on the topic page: measured stats, 擅长 and 注意 with evidence counts. */
  card: string;
  /** 待复核 lines shown when the row is expanded. */
  pending: { text: string }[];
}

/** A row of the profiles board: what the page shows, without the members' Markdown (detail). */
export type BookRecord = Omit<ProfileRecord, 'detail'>;

export interface ProfilesBook {
  schemaVersion: 1;
  updatedAt: number;
  sources: Record<string, boolean>;
  stats: { l: string; v: string | number }[];
  noModels: boolean;
  noClients: boolean;
  models: BookRecord[];
  clients: BookRecord[];
}

export interface HistoryEntry {
  key: string;
  kind: 'model' | 'client';
  version: number;
  at: number;
  by: string;
  byModel: string | null;
  lines: ProfileLines;
  families?: string[];
  verifiedFamilies?: string[];
  pendingFamilies?: PendingFamilies;
}

export interface WakeupModelState {
  lastWokeAt?: number;
  lastRewrittenAt?: number;
  /** Qualifying 14-day cross-family evidence IDs a cross-family/owner `profiles.write` was shown or cited. */
  reviewedEvidenceIds?: string[];
  /** Wakeup notices not yet answered, by notice message ID: who received it, when, and which evidence it showed. */
  notices?: Record<string, { member: string; at: number; ids: string[] }>;
  pendingReason?: 'evidence' | 'expired' | 'new_model';
  pendingEvidenceIds?: string[];
  baselineRequested?: boolean;
  lastFamilyWokeAt?: number;
  lastFamilyWokeStage?: string;
}

export interface WakeupState {
  models: Record<string, WakeupModelState>;
  memberLastWokeAt: Record<string, number>;
}

export interface MemberLatestModel {
  model: string;
  at: number;
  turnId?: string;
}

export interface SourceModule {
  id: string;
  kind: SourceKind;
  available(ctx: Ctx): boolean;
  start(
    ctx: Ctx,
    record: (obs: Observation | Observation[]) => void,
    replace: (sourceId: string, obs: Observation[]) => void,
  ): Disposer | void;
  rebuild(ctx: Ctx, since: number): Promise<Observation[]> | Observation[];
}
