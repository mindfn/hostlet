import type { LText } from '../core/i18n.ts';
import type { TurnRecord } from '../core/a2a.ts';
import type { Op } from '../core/entry.ts';
import type { NoticeAction } from '../core/notices.ts';
import type { Locator, ResourceRef, parseResource, resourceWithin } from '../core/resource.ts';
import type { Child } from '../core/spawn.ts';
import type { ApprovalInput, ClientAccountStorage, Member, Message, Sender, SignField, Topic, TopicView as PluginTopicView } from '../core/types.ts';
import type { Action, Ctx, Disposer, Events } from '../runtime/runtime.ts';
import type {
  ConfigDeclaration, ConfigField, ConfigSaveResult, ConfigurationStep, ConfigurationVariants, LocalizedText,
  OperationRef, Scalar, FieldValue, ConfigRecord, Setting, RequiredWhen, VariantTest,
} from '../core/config-schema.ts';

export type {
  ConfigDeclaration, ConfigField, ConfigKind, ConfigOption, ConfigSaveResult, ConfigUnit, ConfigurationStep,
  ConfigurationVariants, LocalizedText, OperationRef, Scalar, FieldValue, ConfigRecord, Setting, RequiredWhen, VariantTest,
} from '../core/config-schema.ts';

// Compatibility aliases for the package configuration vocabulary already used by plugins.
export type ValueKind = 'string' | 'number' | 'url' | 'boolean' | 'select' | 'list' | 'member' | 'map';
export type ValueField = ConfigField;
export type ConfigurationValue = ConfigField;
export type ConfigurationOperation = ConfigField & { kind: 'operation'; target: string[]; actions: ConfigurationStep[] };
export type ConfigurationField = ConfigField;

/** Display and navigation only. Operations save credentials on the server. */
export interface ConfigurationOperationResult {
  state: 'pending' | 'done' | 'error';
  label?: string;
  step?: string;
  saved?: true;
  expiresAt?: number;
  pollAfter?: number;
  render?: ConfigurationStep['resultRender'];
  data?: string | { url: string } | { path: string; title?: string; note?: string };
}

export interface PluginManifest {
  pluginId: string;
  version?: string;
  /** Semver range of Hostlet versions this plugin can run with. */
  hostlet?: string;
  name?: string;
  /** Keep this core capability out of the console's default plugin list and its enable/disable controls. */
  foundation?: boolean;
  /** Capability group IDs implemented by this plugin (declared in CAPABILITY_GROUPS). */
  implements?: string[];
  /** MCP server names this plugin's tools use. They stay reserved while it is switched off. */
  mcpServers?: string[];
  /** `topic`: what the plugin keeps is a topic's. It is asked for on the host that topic is kept on, and can be shared with it. */
  scope?: 'topic' | 'host';
  /** Offer a switch per topic. Built-in packages default to false, external packages to true. Object form also sets its default and short discovery labels. */
  topicSwitch?: boolean | { default?: boolean; labels?: string[] };
  /** Image path inside the package. Used for member identities without their own image. */
  icon?: string;
  /** Directory inside the package containing the console PDL and optional view module. */
  console?: string;
  description?: LocalizedText;
  steps?: (string | { text: LocalizedText; mode?: string })[];
  configuration?: ConfigField[];
  configurationVariants?: ConfigurationVariants;
  /** Group-level configuration metadata registered with the unified host config registry. */
  visibility?: 'system' | 'private';
  approvalRisk?: LocalizedText;
  /** The one topic this plugin owns, created only when the plugin asks for it. */
  topic?: { title: string; summary: string; /** @deprecated Ignored at runtime; topic ordering replaces pinning. */ pinned?: boolean; view?: PluginTopicView };
  runtime?: { entrypoint?: string };
}

/** A single plugin group. Callbacks operate on the target topic, including pending edits in the form. */
export interface TopicOptionGroup {
  title?: LocalizedText;
  fields: ConfigField[];
  when?(topic: Readonly<Topic>): boolean;
  /** Top-level fields can become hidden or read-only, but static restrictions cannot be lifted. */
  resolve?(topic: Readonly<Topic>, values: Readonly<Record<string, Setting>>): Record<string, Pick<ConfigField, 'options' | 'description' | 'error' | 'readonly' | 'hidden'>>;
}

export interface TopicOptions {
  /** Current saved values in this plugin's namespace and the version for a conditional write. */
  read(topicId: string): { values: Record<string, Setting>; version: number };
  /** Null deletes a key. An explicit reset invalidates outstanding edits even when already empty. */
  patch(topicId: string, updates: Record<string, Setting | null>, version: number): void;
  /** Refresh an open editor after a change in applicability or dynamic choices. */
  refresh(topicId: string): void;
}

export interface ExternalPluginContext {
  id: string;
  /** Directory that contains the plugin package, which can be separate from its data directory. */
  dir: string;
  manifest?: PluginManifest;
  config: {
    get(key: string): Setting | undefined;
    all(): Record<string, Setting>;
    set(key: string, value: Setting | null): void;
    /** Register host-managed settings while running. Saved values are available on the next read. */
    declare(fields: ConfigField[]): Disposer;
    applyOperation(operationKey: string, updates: Record<string, unknown>): Promise<ConfigSaveResult>;
  };
  /** Declare once during start. The host withdraws the declaration when the plugin stops. */
  topicOptions(group: TopicOptionGroup): TopicOptions;
  secrets: { get(key: string): string | undefined };
  /** The topic declared by this plugin: the bound one if there is one, else created from the manifest declaration. */
  topic(): Topic;
  /** Ask the host to restart this plugin (read its code again and start it) once the current call returns: for configuration read only at start. */
  reload(): void;
}

declare module '../runtime/runtime.ts' {
  interface Events {
    'plugin.changed': { name: string; kind: 'installed' | 'updated' | 'uninstalled' | 'enabled' | 'disabled' | 'reloaded' | 'configured' };
  }
}

// Console extensions.
export interface TopicView {
  id: string;
  view?: string;
  title: string;
  icon?: string;
  about?: string;
  /** Where this view can open. Defaults to `['panel']` (workbench) when omitted. */
  places?: ('main' | 'panel')[];
  defaultPanel?: string;
  /** Include this view in the default workbench tabs. */
  defaultPanelTab?: true;
  /**
   * The full page (a `route` of this fragment's `views`) with the same content: opened in place of the view when its
   * entry is moved out of the workbench or no workbench is on screen. Not needed when the route is named like the
   * view's `id`; with neither, the view has no page of its own.
   */
  page?: string;
  cap?: string;
  group?: string;
  /** Collapse the left navigation once when this view becomes the main stage. */
  collapseNavOnMain?: true;
  localPage?: true;
  activeTopic?: true;
  /**
   * The operation the view is no use without. Where it cannot be done (`topics.ops`), the view cannot be opened. Name
   * only one that gives what is in the topic itself: a topic on another host lists no other views. One that shows
   * something of this computer in a topic (tasks, jobs, skills) goes without, whatever it reads.
   */
  requireOp?: string;
}

export interface ResourceKindSpec {
  /** Owner segment names a topicId ('topic') or belongs to the current active topic ('active'). Default 'topic'. */
  owner?: 'topic' | 'active';
  /** Allow trailing #L... / :line suffix on the path. */
  lineSuffix?: true;
  /** Require exactly one path segment after <owner> (e.g. res:work/<topicId>/<workId>). */
  singleSegment?: true;
  /** Bare/self-titled display mode: decoded relative 'path' (default) or async 'address' via address.labels. */
  label?: 'path' | 'address';
}

export interface ConsoleFragment {
  /** Load the companion module when enabled, before opening the initial route. */
  eager?: true;
  ns?: string;
  topicViews?: TopicView[];
  /** Canonical res:<kind>/<owner>/<path> resource URI kinds contributed by this plugin. */
  resources?: Record<string, ResourceKindSpec>;
  /**
   * Operation results of a kind (a config field's `resultRender`) this plugin shows: the console opens a dialog with
   * `view` (and `layout`) and hands it the result as `ui.dialogState().result` ({ kind, data, title, onExit }).
   * An optional `icon` names the button icon shown on actions targeting this result kind. `localPage` views open only
   * on a local console; elsewhere a card's running step shows its note instead.
   */
  results?: Record<string, { view: string; layout?: string; icon?: string; localPage?: true }>;
  icons?: Record<string, unknown>;
  i18n?: Record<string, unknown>;
  rows?: Record<string, unknown>;
  inserts?: object[];
  templates?: object[];
  views?: Record<string, Record<string, unknown>>;
  popups?: Record<string, unknown>;
  requests?: Record<string, { path: string; method?: string; query?: object; body?: object; invalidateOn?: string[]; pushed?: string }>;
  components?: { js?: string[]; css?: string[]; module?: string };
  documentTools?: { module: string; actions: string[]; references?: string[] };
  replaces?: Record<string, { use: string; props: string[] }>;
}
/** A short plain-text label for each requested address the reader can see. */
export type AddressLabelResolver = (input: { addresses: ReadonlySet<string>; memberId: string }) =>
  Record<string, string> | undefined | Promise<Record<string, string> | undefined>;
export interface ConsoleRegistry {
  register(plugin: string, fragment: ConsoleFragment): Disposer;
  /** Name the addresses this module or plugin owns wherever a console shows them. */
  registerLabels(resolve: AddressLabelResolver): Disposer;
}

/** Exit summary reported when a plugin-started CommandTerminal finishes. */
export interface CommandExit {
  code: number | null;
  signal?: number;
  /** Last lines of plain-text output (ANSI stripped, bounded) for background completion notices. */
  tail: string;
}

/** A plugin-selected command that an owner can open in the local console. */
export interface CommandTerminal {
  path: string;
  exited: Promise<CommandExit>;
  close(): Promise<void>;
}

/** Receives the command's current replay buffer, including records split across PTY reads. */
export type CommandOutput = (output: string) => Promise<unknown> | void;

declare module '../runtime/runtime.ts' {
  interface Services {
    console: ConsoleRegistry;
    terminal: { command(command: [string, ...string[]], cwd: string, env: NodeJS.ProcessEnv, onOutput?: CommandOutput): CommandTerminal };
  }
  interface Events {
    /** The console registry is available; optional contributors can register again on enable. */
    'console.ready': Record<string, never>;
  }
}

// Background jobs.
export interface JobStart {
  id: string;
  topicId: string;
  memberId: string;
  thread?: string;
  fromThread?: string;
  replyTo?: string;
  startedMessageId?: string;
  command: string;
  note: string;
  startedAt: number;
}

/**
 * Long commands a member wants to wait for. The host runs them, not the member's CLI, so the result reaches the
 * topic whatever happens to the member's instance meanwhile: when a job ends, a message in the topic tells
 * the member, which wakes it.
 */
export interface Job extends JobStart {
  /** A watch has no process of its own between probes. */
  child?: Child;
  output: string;
  stopped?: boolean;
}

export interface Background {
  start(input: { topicId: string; memberId: string; command: string; note?: string; thread?: string; fromThread?: string; replyTo?: string; startedMessageId?: string }): string;
  get(id: string): Job | undefined;
  running(topicId: string): Pick<JobStart, 'memberId' | 'thread' | 'startedAt'>[];
}

declare module '../runtime/runtime.ts' {
  interface Services {
    background: Background;
  }
  interface Events {
    'background.started': { topicId: string };
    'background.finished': {
      jobId: string;
      topicId: string;
      memberId: string;
      code: number | null;
      signal: string | null;
      stopped: boolean;
      messageId?: string;
      error?: string;
    };
  }
}

// Card producers and consumers.
/** Whether something was done, and what is to be said about it. `unconfirmed`: it may or may not have been done. */
export interface CardResult {
  ok: boolean;
  text?: string;
  unconfirmed?: boolean;
}

export type InputValues = Record<string, Record<string, string>>;
export type CardCloseReason = 'withdrawn' | 'expired' | 'target_unavailable' | 'superseded';

/** One thing to approve, with optional facts and an exact payload to inspect. */
export interface CardItem {
  id: string;
  title?: string;
  detail?: string;
  result?: CardResult;
  option?: string;
  inputs?: ApprovalInput[];
  fields?: { label: string; value: string; tone?: 'warn' }[];
  code?: { label: string; text: string; open?: boolean };
}

/** One member's vote on a card that members may sign, with the turn it was given in. */
export interface Signature {
  by: string;
  at: number;
  turnId?: string;
  approved: boolean;
  text: string;
  values?: Record<string, string>;
}

/**
 * Who besides the people a card asks may sign it, and how many votes settle it. Fixed once `openedAt` is set:
 * `who` is invited, `need` approvals settle it, a dissent either blocks member settlement (`block`) or rejects it.
 */
export interface Quorum {
  need: number;
  who: string[];
  openedAt?: number;
  onReject?: 'block' | 'reject';
  fields?: SignField[];
  blocked?: string;
}

/** What a person answered a card with; `via: 'quorum'` when members' signatures settled it. */
export interface CardAnswer {
  by: string;
  at: number;
  picked?: string[];
  text?: string;
  approved?: boolean;
  remember?: boolean;
  filled?: Record<string, string[]>;
  via?: 'owner' | 'quorum' | 'consent';
  signs?: Signature[];
  /** For `via: 'consent'`: the owner's own message the answer stands on, and the member that brought it. */
  evidence?: string;
  relayedBy?: string;
}

/** A question whose answer and outcome are kept on the same card. */
export interface Card {
  kind: string;
  ask?: string;
  to?: string[];
  title: string;
  body?: string;
  by?: string;
  data?: Record<string, unknown>;
  /** A part may say who a reply to its message goes to: the member it was asked on behalf of. */
  answerTo?: string;
  options?: { id: string; label: string; detail?: string; image?: string; open?: string }[];
  multi?: boolean;
  other?: boolean;
  items?: CardItem[];
  approve?: string;
  reject?: string;
  remember?: string;
  rev: number;
  state: 'pending' | 'answered' | 'closed';
  answer?: CardAnswer;
  outcome?: CardResult;
  note?: string;
  closeReason?: CardCloseReason;
  quorum?: Quorum;
  signs?: Signature[];
  expiresAt?: number;
  /**
   * An approved step that is still running, shown by the result view a plugin declares for `render` (its pdl
   * `results`), which is handed `data`. Gone once the card has an outcome.
   */
  live?: { render: string; data: Record<string, unknown> };
  /** Plugin-provided display text. Options use their answer ids. */
  i18n?: { title: LText; body?: LText; options?: Record<string, LText> };
}

/** A card as its sender gives it: what is asked. Options and items given without an id are numbered. */
export type NewCard = Omit<Card, 'ask' | 'to' | 'rev' | 'state' | 'answer' | 'outcome' | 'note' | 'closeReason' | 'signs' | 'options' | 'items' | 'answerTo' | 'live'> & {
  options?: (Omit<NonNullable<Card['options']>[number], 'id'> & { id?: string })[];
  items?: (Omit<CardItem, 'id' | 'result'> & { id?: string })[];
};

/** What a card's sender is handed once a person has answered it. */
export interface Answered {
  message: Message;
  card: Card;
  answer: CardAnswer;
}

/**
 * Cards: a member or a plugin asks a person for an answer with something the person answers on the thing itself.
 * Two kinds are answered here, a choice and an approval; a plugin may draw a kind of its own under one of them.
 * A card is a message in the channel or part of a live reply. What becomes of it is kept on it.
 */
export interface Cards {
  /** Put a card in a topic's channel, for the targets it asks (the owner, when nobody is named). */
  send(input: {
    topicId: string; from: Sender; card: NewCard; to?: string[]; replyTo?: string | null;
    fromThread?: string; inbox?: false; visibility?: Message['visibility']; allowAgentTarget?: boolean;
  }): Message;
  /** Change what is asked (one more thing to approve, other words). Only while it waits for its answer. */
  update(id: string, patch: Partial<NewCard>): Message;
  /**
   * Once it is answered: write on the card what was done about it. `tell`: hand the card to these members to read.
   * `live`: an approved step still running and the view that shows it (`null` clears it); it goes with the next
   * `results` or `outcome` written without one, and cannot come with an outcome.
   */
  report(id: string, report: { results?: Record<string, CardResult>; outcome?: CardResult; tell?: string[]; live?: Card['live'] | null }): Message;
  /** Close a standalone card that still waits, leaving it in the channel and clearing its inbox receipts. */
  close(id: string, note?: string, opts?: { reason?: CardCloseReason }): Message;
  /**
   * A target answers, or an invited member signs. Only one who was asked, only once, and only the card as it is now
   * (`rev`). A target's answer settles it; members' votes settle it once `quorum.need` approve, and a dissent blocks
   * them or rejects it. The settled answer goes back to the member, the plugin's handler, or the adapter waiting.
   */
  answer(id: string, by: string, answer: {
    rev: number; picked?: string[]; text?: string; approved?: boolean; remember?: boolean; ask?: string;
    values?: Record<string, string>; turnId?: string; inputs?: InputValues;
    /** The owner's answer is their own words in a message replying to the card, relayed by a member (`cards.answer` with `on`). */
    consent?: { evidence: string; relayedBy: string };
  }): Message;
  /** Approved cards that have no outcome written yet: what was approved may not have been done. */
  awaitingOutcome(filter?: { from?: Sender }): Message[];
  get(id: string): Message | undefined;
  /** The cards that wait for their answer. */
  pending(filter?: { topicId?: string; from?: Sender }): Message[];
  /** A sender may refresh a waiting card against current data before the owner's answer is recorded. */
  onRefresh(refresh: CardRefresher): Disposer;
}

/** Sees every waiting card the owner is about to answer; it refreshes only the ones its sender sent. */
export type CardRefresher = (message: Message) => void | Promise<void>;

export type ConsumerOutcome = CardResult | { outcome?: CardResult; tell?: false };
export type Consumer = (answered: Answered) => ConsumerOutcome | void | Promise<ConsumerOutcome | void>;
/** The source plugin validates the private submission before the public answer is committed. */
export type InputConsumer = (inputs: InputValues) => Consumer;

/** Structured lifecycle events emitted by the approval provider (`host-api`) for every approval card. */
export interface ApprovalRequestedEvent {
  card: string;
  topicId: string;
  op: string;
  args: unknown;
  by: string;
  turnId?: string;
}

export interface ApprovalSettledEvent extends ApprovalRequestedEvent {
  resolution: 'approved' | 'rejected' | 'withdrawn' | 'expired';
  via?: 'owner' | 'quorum' | 'consent';
  answer?: CardAnswer;
  note?: string;
}

declare module '../runtime/runtime.ts' {
  interface Services {
    cards: Cards;
  }
  interface Events {
    /** The accepted answer, published only after the source message has been revised. */
    'card.answered': Answered;
    /** A sender may claim a request before its answer is recorded. The consumer receives the persisted answer. */
    'card.answering': {
      message: Message;
      /** The answer about to be kept. */
      answer: CardAnswer;
      accept(consume: Consumer): void;
      /** Only the context that registered the sending identity can bind a private preflight and execution. */
      acceptInputs?(owner: Ctx, prepare: InputConsumer): void;
      /** Members' votes are about to settle it: the sender may refuse, and the card waits for the people it asks. */
      refuse?(reason: string): void;
    };
    /** A member's vote was kept on a card that still waits (or now waits for the people it asks). */
    'card.signed': { message: Message; card: Card; signature: Signature };
    /** A pending standalone card was closed (withdrawn, expired, target_unavailable or superseded). */
    'card.closed': { message: Message; card: Card; note?: string; reason?: CardCloseReason };
    'approval.requested': ApprovalRequestedEvent;
    'approval.settled': ApprovalSettledEvent;
  }
}

/** A local Git update observed by the review hook. The actor and turn are present only for a pre-bound member intent. */
export interface ReviewMergedEvent {
  dir: string;
  old: string;
  new: string;
  card: string;
  at: number;
  commit: string;
  plan: string;
  intent?: string;
  by?: string;
  turnId?: string;
}

export interface ReviewRecord {
  dir: string;
  repo: string;
  branch: string;
  commit: string;
  plan: string;
  reviewer: string;
  fixes?: { commit: string; stage: '实现' | '转述' | '需求' | '未知'; source?: string; missed?: boolean };
  supersedes?: string;
  card: string;
  author: string;
  topicId: string;
  turnId?: string;
  at: number;
  source: PlanSource;
  decision?: Pick<ApprovalSettledEvent, 'resolution' | 'via' | 'answer' | 'note'>;
  revoked?: { by: string; at: number; text: string };
  status: ApprovalSettledEvent['resolution'] | 'pending' | 'revoked' | 'merged';
  signatures: Signature[];
  updates: ReviewMergedEvent[];
}

/** Emitted when a signer or the owner revokes a previously approved, unmerged review. */
export interface ReviewRevokedEvent {
  card: string;
  dir: string;
  commit: string;
  plan: string;
  by: string;
  at: number;
  text: string;
}

export interface ReviewService {
  list(opts?: { after?: string; limit?: number }): { items: ReviewRecord[]; next: string | null };
}

declare module '../runtime/runtime.ts' {
  interface Services {
    review: ReviewService;
  }
  interface Events {
    'review.merged': ReviewMergedEvent;
    'review.revoked': ReviewRevokedEvent;
  }
}

// Plan progress.
export interface PlanSource {
  message?: string;
  doc?: { resource: string; section?: string };
  assignment?: string;
}

declare module '../runtime/runtime.ts' {
  interface Services {
    plans: {
      source(id: string): PlanSource | undefined;
    };
  }
  interface Events {
    'plans.changed': { topicIds: string[] };
    /** The annotations kept in a topic, or whether what they are on is still there. */
    'annotations.changed': { topicId: string };
  }
}

// Member health.
export interface MemberHealthAttempt {
  replyId: string;
  turnId: string;
}
export interface MemberHealthReference extends MemberHealthAttempt {
  topicId: string;
  memberId: string;
}
export interface MemberHealthIssue extends MemberHealthReference {
  reason: string | null;
  failedAt: number;
}

declare module '../runtime/runtime.ts' {
  interface Services {
    memberHealth: {
      /** Pending actionable failures visible to the viewer, newest first. `state`/`since` follow the most recent one. */
      status(memberId: string, viewerId: string): { state: 'ok' | 'failed'; since?: number; failures: MemberHealthIssue[] };
    };
  }
  interface Events {
    'memberHealth.changed': { memberId: string };
  }
}

// Recovery progress, for its own console page. Nothing else depends on it.
declare module '../runtime/runtime.ts' {
  interface Events {
    'recovery.changed': Record<string, never>;
  }
}

// External MCP sources.
export type McpChange =
  | { name: string; topicId?: string; kind: 'added' | 'updated' | 'removed' }
  | { name: string; topicId?: string; kind: 'switched'; on: boolean }
  | { name: string; topicId: string; kind: 'overridden'; on: boolean | null }
  | { name: string; topicId: string; kind: 'selected'; choice: SourceChoice | null };

declare module '../runtime/runtime.ts' {
  interface Events {
    'mcp.changed': McpChange;
  }
}

// Skill sources.
export type SourceChoice = 'keep-local' | 'use-upstream';
export type SkillChange =
  | { kind: 'sources'; name?: never; topicId?: never }
  | { name: string; topicId?: string; kind: 'installed' }
  | { name: string; topicId?: never; kind: 'switched'; on: boolean }
  | { name: string; topicId: string; kind: 'overridden'; on: boolean | null }
  | { name: string; topicId: string; kind: 'selected'; place: string; choice: SourceChoice | null };

/** One topic-root record declared by the host or a plugin, optionally with a short description for the storage whitelist. */
export interface TopicRecordDecl {
  name: string;
  about?: string;
}

/** One resolved read-only system record at topic roots: who declared it and what it is for. */
export interface SystemTopicRecord {
  name: string;
  /** Plugin name that declared this record, or `'core'` for the host itself. */
  owner: string;
  /** Display title of the declaring plugin; omitted for `'core'`. */
  ownerTitle?: string;
  /** Short description of the file or directory when provided by the owner. */
  about?: string;
}

/** Where plugins bring their own skills. */
export interface SkillsRegistry {
  /** A plugin's own skills: the directory they are in (by convention `skills/` in the plugin's folder), one folder a skill. */
  registerDir(dir: string): Disposer;
}

/** Names at a topic's root that a plugin writes and keeps (`works.json`, `.claude`): storage cleanup never treats them as `other`. */
export type TopicRecords = string | TopicRecordDecl | readonly (string | TopicRecordDecl)[];

declare module '../runtime/runtime.ts' {
  interface Services {
    skills: SkillsRegistry;
  }
  interface Events {
    'skills.changed': SkillChange;
  }
}

// Host and restart progress.
/** One line per piece of work a plugin would lose if the host stopped now. */
export type RestartBusyCheck = () => string | string[] | undefined | Promise<string | string[] | undefined>;

export interface RestartService {
  /** Asked each time a restart waits for work to finish. */
  registerBusy(check: RestartBusyCheck): Disposer;
}

declare module '../runtime/runtime.ts' {
  interface Services {
    restart: RestartService;
  }
  interface Events {
    'restart.changed': RestartStatus;
  }
}

/** Who asked for the restart: a member in a topic, or a person (neither). */
export interface RestartAsker {
  topicId?: string;
  memberId?: string;
  note: string;
  askedAt: number;
}

export type RestartPhase = 'pending' | 'snoozed' | 'idle' | 'holding' | 'stalled' | 'checking' | 'refused';

/** One thing the restart waits on: a running turn (worded by whoever shows it), or a line another plugin wrote. */
export type RestartWaitItem =
  | { topicId: string; memberId: string; turnId?: string; startedAt: number; long?: true; noAppend?: true }
  | { text: string };

export interface RestartStatus {
  supervised: boolean;
  checking: boolean;
  waiting: {
    askers: RestartAsker[];
    phase: RestartPhase;
    holding: boolean;
    next: number | null;
    on: RestartWaitItem[];
    asked: { topicId: string; memberId: string }[];
    /** What can be done now; null while the reminder is snoozed, which hides the list. */
    detail: { actions: NoticeAction[] } | null;
    problem?: string;
  } | null;
}

declare module '../runtime/runtime.ts' {
  interface Events {
    /** The host is to stop and be started again with the code as it is now. Whoever owns the process does it. */
    'host.restart': Record<string, never>;
  }
}

// Schedule registration.
/**
 * When a task is due. There are three kinds and no more: one time, every so many minutes, and a time of day on
 * every day or on some days of the week. Times of day are in the machine's own time zone.
 */
export type When =
  | { kind: 'once'; at: number }
  /** Due at `from` + n × `minutes`, n ≥ 1. */
  | { kind: 'every'; minutes: number; from: number }
  /** `time` is HH:MM. `days`: 0 is Sunday … 6 is Saturday; absent means every day. */
  | { kind: 'daily'; time: string; days?: number[] };

export interface ScheduledOp {
  op: string;
  args: Record<string, unknown>;
  about?: string;
  ref?: string;
  key: string;
  when: When | { kind: 'every'; minutes: number };
}

declare module '../runtime/runtime.ts' {
  interface Services {
    schedule: { register(input: ScheduledOp, by: string): Disposer };
  }
  interface Events {
    /** A task, a run or a calendar event changed (on the host only; consoles get the pushed schedule views). */
    'schedule.changed': Record<string, never>;
  }
}

// Member context.
export interface ContextMark {
  /** Percentage mark (0..100) shown on the execution panel context gauge. */
  at: number;
  /** Localized suffix appended to context summaries and tooltips. */
  note: string;
}

/** Optional threshold mark shown on a member's execution context gauge; the first one given is shown. */
export type ContextMarkProvider = (member: Member) => ContextMark | undefined | Promise<ContextMark | undefined>;

declare module '../runtime/runtime.ts' {
  interface Services {
    sessions: { registerContextMark(mark: ContextMarkProvider): Disposer };
  }
}

// Tool providers and callers.
/** Who is calling: every MCP server handed to a member's CLI comes with a token that names its topic and member. */
export interface ToolCaller {
  topicId: string;
  member: Member;
  /** Default source message ID of the caller's live turn (if called during a member turn). */
  messageId?: string;
}

export interface ToolSource {
  core?: true;
  plugin?: string;
  title: string;
}

export interface Tool {
  name: string;
  description: string;
  /** JSON Schema of the arguments. */
  input: Record<string, unknown>;
  /** Which plugin registered this tool; omitted for host core operations. */
  plugin?: string;
  /** Prefer eager schema loading on clients with native lazy loading. */
  eager?: boolean;
  run(args: any, caller: ToolCaller): unknown | Promise<unknown>;
}

export interface ToolSummary {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  source: ToolSource;
}

export interface ToolServerSummary {
  server: string;
  url: string;
  tools: ToolSummary[];
}

export interface ProbedTool {
  name: string;
  description: string;
  inputSchema?: Record<string, unknown>;
}

export interface MountedServer {
  /** The plugin shown as the source of this service's tools. */
  plugin?: string;
  /** Known tools for the console. Reading this must not wake the service. */
  tools?(): ProbedTool[];
  /** Prefer the whole group or named tools eagerly; omitted or empty means lazy. */
  eager?: true | string[];
  /** Handle JSON-RPC after host authentication. A missing caller is a read-only probe. */
  handle(body: unknown, caller: ToolCaller | undefined, meta: { protocolVersion?: string }): Promise<unknown>;
}

/**
 * Tools for members, grouped into MCP servers. Core and stable high-frequency tools share the `hostlet` server;
 * optional domain plugins register tools or mount a JSON-RPC handler. All share the host's one port and caller
 * authentication. An operation declared as a tool uses its group here and runs through `entry`.
 */
export interface Tools {
  register(server: string, tool: Tool): Disposer;
  mount(server: string, mounted: MountedServer): Disposer;
  /** An unscoped lookup includes all registrations. A topic sees only contributions from its enabled plugins. */
  servers(topicId?: string): ToolServerSummary[];
  /** All named tools must be visible in this group, with the group's topic switch on. */
  available(topicId: string, server: string, ...names: [string, ...string[]]): boolean;
  /** Server names no other source may take: every name in use now, and every name an installed plugin declares. */
  reservedServers(): string[];
  /** Connect to one of the host's own MCP endpoints over HTTP and list its tools. */
  probe(server: string): Promise<ProbedTool[]>;
  /** Record something that happened on the host for host.events. */
  recordEvent(type: string, summary: string): void;
}

export interface ToolResultNote {
  readonly text: string;
  /** Claim check executed immediately before appending to the MCP response. */
  active?(): boolean;
  /** Delivery confirmation fired on HTTP response `finish` / `close`. */
  finished?(sent: boolean): void;
}

/** Shared context for `tools.result` (preserves active/finished delivery confirmation semantics). */
export interface ToolResultContext {
  readonly topicId: string;
  readonly memberId: string;
  readonly turnId: string;
  readonly notes: readonly ToolResultNote[];
  appendNote(note: ToolResultNote): void;
}

declare module '../runtime/runtime.ts' {
  interface Services {
    tools: Tools;
  }
  interface PipelinePhases {
    /** Optional text appended after a local tool result on the same running turn. */
    'tools.result': ToolResultContext;
  }
}

// Works and resource views.
export interface WorkSource {
  topicId: string;
  via: 'ancestor' | 'ref';
  note?: string;
}

/**
 * A work is anything a topic made. Four kinds, and no more: a file (a document, a picture, sound, video), a link
 * (a page, a pull request, an issue), a note (a conclusion in words), a commit (in a repository the topic uses).
 */
export interface Work {
  id: ResourceRef;
  resource: ResourceRef;
  kind: 'file' | 'link' | 'note' | 'commit';
  title: string;
  path?: string;
  url?: string;
  text?: string;
  repo?: string;
  hash?: string;
  by: string;
  byBasis?: FileBasis;
  updatedBy?: string;
  updatedByBasis?: FileBasis;
  registeredBy?: string;
  at: number;
  pinned: boolean;
  /** A formal artifact in the source topic: a file under artifacts/, a conclusion, or a pinned item. */
  current: boolean;
  from?: WorkSource;
}

export interface WorkReceiver {
  surface: string;
  target: string;
  events: readonly string[];
  receive(topicId: string, op: WorkOp): void | Promise<void>;
}

export type EventBody = {
  event: string;
  locator?: Locator;
  payload?: Record<string, unknown>;
};
export type WorkEvent = EventBody & (
  { resource: ResourceRef; surface?: never; target?: never } |
  { resource?: never; surface: string; target: string }
);
export type WorkOp = WorkEvent & { by: string; at: number };

export interface ResolvedResource {
  resource: ResourceRef;
  kind: 'file' | 'link' | 'note' | 'commit';
  title: string;
  path?: string;
  content?: string;
  url?: string;
  text?: string;
}

export interface ViewerCapabilities {
  editable?: boolean;
  annotatable?: boolean;
  actions?: readonly string[];
  /**
   * What the viewer page can follow when two viewers of the same kind are side by side:
   * `playback` (play, pause, time), `scroll` (scroll ratio) or `page`. The page takes
   * `link.control` and reports `link.changed` on the `hostlet-frame/v1` channel.
   */
  link?: readonly string[];
}
export interface OpenTarget {
  /** Optional bridged web preview for the locator. The normal target remains available as the source viewer. */
  previewUrl?: string;
  url: string;
  frame?: true;
  initialUrl?: string;
  inline?: 'image' | 'text' | 'binary';
  renderer?: string;
}
export interface ViewerRegistration {
  id: string;
  match: { exts?: readonly string[]; mime?: readonly string[]; kinds?: readonly ResolvedResource['kind'][] };
  priority?: number;
  capabilities: ViewerCapabilities;
  editor?: FileEditor;
  open(resource: ResolvedResource, ctx: { topicId: string; locator?: Locator }): OpenTarget;
}
export interface ResourceView {
  resource: ResourceRef;
  title: string;
  content?: string;
  url?: string;
  text?: string;
  reveal?: boolean;
  /** The local viewer offers to open this Office original in the system default application. */
  launch?: boolean;
  capabilities: ViewerCapabilities;
  open: OpenTarget;
}

export type DocxSegment = { index: number; text: string };
type DocxSplitPiece = { kind: 't'; index: number; start: number; end: number } | { kind: 'br'; start: number; end: number };
type DocxSegmentMark =
  | { kind: 'run'; rStart: number; firstText: string; drops?: number[]; prefix?: string }
  | { kind: 'split'; rStart: number; rEnd: number; rpr?: [number, number]; items: DocxSplitPiece[]; firstText: string; prefix?: string }
  | { kind: 'split-part'; firstText: string }
  | { kind: 'empty-p'; start: number; end: number; empty: boolean; rpr?: [number, number]; prefix?: string };

export type XlsxCellValue = string | number | boolean | null;
export type XlsxCellChange = { sheet: number; ref: string; value: XlsxCellValue };
type XlsxCellLock = 'formula' | 'date' | 'richText' | 'error' | 'complex';
type XlsxSheetEditModel = {
  index: number;
  name: string;
  protected: boolean;
  hasFormulas: boolean;
  truncated: boolean;
  rowLimit: number;
  merges: string[];
  formulaRanges: string[];
  locked: Record<string, XlsxCellLock>;
  textFormatRefs: string[];
  rawValues: Record<string, string | number | boolean>;
};

export type EditReadOptions = { sheet?: number };
export type DocumentChange = { text?: string; segments?: DocxSegment[]; cells?: XlsxCellChange[] };
type EditModel =
  | { format: 'text'; text: string }
  | { format: 'docx'; part: string; segments: DocxSegment[]; marks: DocxSegmentMark[] }
  | { format: 'xlsx'; sheetCount: number; sheet: XlsxSheetEditModel };
export interface FileEditor {
  read(bytes: Buffer, options?: EditReadOptions): EditModel | Promise<EditModel>;
  apply(bytes: Buffer, change: DocumentChange): Buffer | Promise<Buffer>;
}

export type FileBasis = 'write' | 'turn';

export interface ResourceRetention {
  retained: boolean;
  protected: boolean;
}

/** `artifacts/` formal outputs, `attachments/` chat files, `tmp/` scratch, `other`: anything at the topic root no one declared. */
export type TopicResourceZone = 'artifacts' | 'attachments' | 'tmp' | 'other';
/** Content category exposed in Storage: image, rich media (audio/video), or file (including whole scratch directories). */
export type StorageCategory = 'image' | 'media' | 'file';
/** The keep rules that apply to one topic resource. Any true field means cleanup does not remove it whole. */
export interface ResourceProtection {
  /** Inside a folder or file marked kept (`files.retain`). */
  retained: boolean;
  /** Pinned itself. */
  pinned: boolean;
  /** Inside a worktree an active topic has mounted as a reference. */
  mounted: boolean;
  /** Holds something kept, pinned or mounted below it, so cleanup splits it instead of removing it whole. */
  protectedDescendant: boolean;
  /** A Git checkout (a folder holding `.git`) or inside one: never cleaned. */
  gitSelf: boolean;
  /** Holds a Git checkout below it, so cleanup splits it instead of removing it whole. */
  gitDescendant: boolean;
}
/** The recorded keep marks on one resource, without the Git checkout checks: see `storage.topicResources.marks`. */
export type ResourceMarks = Pick<ResourceProtection, 'retained' | 'pinned' | 'mounted' | 'protectedDescendant'>;
export interface TopicCleanupEntry {
  topicId: string;
  resource: ResourceRef;
  path: string;
  zone: TopicResourceZone;
  category: StorageCategory;
  /** True when this entry is a whole unprotected directory removed asynchronously as one unit. */
  isDir: boolean;
  /** Regular file count inside this unit (1 for a file, >= 0 for a directory). */
  files: number;
  /** Logical bytes, using regular files' stat.size. */
  bytes: number;
  /** Last modification time in ms (newest change for a directory unit). */
  modifiedAt: number;
  /** Identity fingerprint for change detection. */
  version: string;
}

/** Single-pass storage scan result for one topic: total regular-file usage plus unprotected cleanup candidates. */
export interface TopicScanResult {
  topicId: string;
  usage: { files: number; bytes: number };
  candidates: TopicCleanupEntry[];
}

/** One cleanable path inside a client account directory, measured whole. */
export interface AccountStorageItem {
  /** Relative to the account directory. */
  path: string;
  kind: ClientAccountStorage['kind'];
  isDir: boolean;
  files: number;
  bytes: number;
  modifiedAt: number;
  version: string;
}
/** A client account directory as Storage shows it. */
export interface AccountStorageEntry {
  accountId: string;
  name: string;
  adapter: string;
  adapterTitle: string;
  /** The whole directory. */
  files: number;
  bytes: number;
  /** A member using the account has a live instance (or the account is being changed): nothing is offered. */
  busy: boolean;
  /** A member using the account holds a session taken in from outside: its session history is not offered. */
  sessionsKept: boolean;
  items: AccountStorageItem[];
}

declare module '../runtime/runtime.ts' {
  interface Services {
    /** Client account directories, from the plugin that owns the accounts. */
    'storage.accounts': {
      inventory(signal?: AbortSignal, onAccount?: (entry: AccountStorageEntry) => void): Promise<AccountStorageEntry[]>;
      /**
       * Measure the listed items again and remove them all if every one is still offered at the same version;
       * undefined (nothing removed) when the account is busy or any item changed.
       */
      clean(
        accountId: string,
        items: readonly { path: string; version: string }[],
        options?: {
          signal?: AbortSignal;
          onPlan?: (plan: { units: number; files: number; bytes: number }) => void;
          onProgress?: (step: { outcome: 'removed' | 'failed'; path: string; item: AccountStorageItem }) => void;
        },
      ): Promise<{ removed: AccountStorageItem[]; failed: number; cancelled?: boolean } | undefined>;
    };
    'storage.topicResources': {
      /** Unprotected cleanup units in `tmp/`, `attachments/` and undeclared `other`. Never scans `artifacts/`. */
      candidates(topicIds: readonly string[], signal?: AbortSignal): Promise<TopicCleanupEntry[]>;
      /** Single-pass scan per topic: total regular-file usage (including `artifacts/` and protected trees) plus cleanup candidates. */
      scan(
        topicIds: readonly string[],
        options?: { signal?: AbortSignal; onTopic?: (result: TopicScanResult) => void },
      ): Promise<TopicScanResult[]>;
      /** The host's and the running plugins' topic-root records with owner and description: read-only, always kept. */
      systemRecords(): Promise<SystemTopicRecord[]>;
      /** Remove the listed units that are still unprotected candidates at the same version; returns what was removed. */
      clean(
        topicId: string,
        entries: readonly { resource: string; version: string }[],
        options?: {
          signal?: AbortSignal;
          onProgress?: (step: { outcome: 'removed' | 'skipped' | 'failed'; resource: string; entry?: TopicCleanupEntry }) => void;
        },
      ): Promise<TopicCleanupEntry[]>;
      /** Why cleanup keeps (or splits) one topic resource, judged by the same rules cleanup uses. Undefined outside a live topic. */
      protection(topicId: string, resource: string): Promise<ResourceProtection | undefined>;
      /**
       * The recorded keep marks on one topic resource (kept, pinned, mounted, or any of those below it), read
       * synchronously so a caller can check and act without yielding. Undefined outside a live topic.
       */
      marks(topicId: string, resource: string): ResourceMarks | undefined;
    };
    works: {
      list(topic: Topic): Work[];
      /** Declare names this module or plugin keeps at topic roots; a function is read again each time cleanup looks. */
      registerTopicRecords(records: TopicRecords | (() => TopicRecords)): Disposer;
      links(prefix: string): { topicId: string; url: string }[];
      link(topic: Topic, input: { title: string; url: string }, by: string): void;
      register(receiver: WorkReceiver): () => void;
      parseResource: typeof parseResource;
      resourceWithin: typeof resourceWithin;
      open(topic: Topic, resource: string, locator?: Locator): ResourceView | undefined;
    };
  }
  interface Capabilities {
    viewer: ViewerRegistration;
  }
}

// Memory contributors, engines, and clients.
export type MemoryKind = 'topic' | 'message' | 'note' | 'page' | 'file';
export type MemoryScope = 'all' | 'topic' | 'subtree';
export type NoteState = 'active' | 'retired';

export interface NoteSource {
  topicId: string | null;
  messageId?: string;
  doc?: string;
}

/** Canonical target supplied by the corpus. A page can also address individual rows. */
export interface MemoryOrigin extends NoteSource {
  url: string;
  resource?: ResourceRef;
  range?: MemoryRange;
  rowAddresses?: Record<string, string>;
}

export interface MemoryDoc {
  origin: MemoryOrigin;
  id: string;
  kind: MemoryKind;
  topicId: string | null;
  topicPath: string[];
  tags: string[];
  title: string;
  who: string;
  text: string;
  state: NoteState;
  version?: number;
  fingerprint: string;
  createdAt: number;
  updatedAt: number;
  meta?: {
    authorId?: string;
    parentId?: string | null;
    dirRefs?: string[];
    topicRefs?: string[];
    archivedAt?: number | null;
    thread?: string | null;
    replyTo?: string | null;
    read?: string[];
    source?: NoteSource;
    mtimeMs?: number;
    size?: number;
    sectionPlugin?: string;
    rowIds?: string[];
    rowAnchors?: Record<string, { title: string; at: number }>;
    rowMessages?: string[];
  };
}

export interface MemoryRange {
  line: number;
  endLine: number;
  heading?: string;
}

export interface MemoryWhere {
  url: string;
  resource?: ResourceRef;
  label: string;
  topicId?: string;
  messageId?: string;
  file?: string;
  heading?: string;
  line?: number;
  endLine?: number;
}

export interface MemorySearchOpts {
  author?: string;
  mode?: string;
  scope?: MemoryScope;
  topicId?: string;
  kinds?: MemoryKind[];
  since?: string;
  until?: string;
  includeRetired?: boolean;
  limit?: number;
}

/** The shell resolves scope and dates once so all engines search the same set of documents. */
export interface MemorySearchFilters {
  authorId?: string;
  mode?: string;
  topicIds?: string[];
  kinds?: MemoryKind[];
  since?: number;
  until?: number;
  includeRetired?: boolean;
  limit: number;
}

export type RankedDoc = MemoryDoc & {
  score?: number;
  match?: { text?: string; heading?: string; line?: number; endLine?: number };
};

export interface MemoryHit {
  id: string;
  kind: MemoryKind;
  state: NoteState;
  topicId: string | null;
  path: string;
  who: string;
  /** The member who wrote it, when that is known. */
  authorId?: string;
  title: string;
  text: string;
  createdAt: number;
  where: MemoryWhere;
  score?: number;
}

export interface MemorySearchResult<Hit = MemoryHit> {
  /** When partial, total is a lower bound. */
  partial?: boolean;
  degraded?: 'broad' | 'busy' | 'connection' | 'author';
  by: string;
  total: number;
  hits: Hit[];
}

export interface MemoryEngineContext {
  dir: string;
  changed(): void;
}

export interface MemorySearchMode {
  id: string;
  label: string;
  about?: string;
  /** Mode-specific queries that have no literal exact-search equivalent (`true` for the whole mode, or specific tokens like `['*']`). */
  noExactFallback?: true | readonly string[];
}

export interface MemoryEngineStatus {
  state: string;
  label: string;
  tone?: 'ok' | 'warn' | 'danger';
  rows?: { label: string; value: string }[];
  log?: string[];
  error?: string;
}

export interface MemoryEngine {
  readonly id: string;
  readonly title: string;
  readonly about: string;
  open(ctx: MemoryEngineContext): Promise<void> | void;
  close?(): Promise<void> | void;
  needsRebuild(): boolean;
  fingerprints(): Promise<Map<string, string>> | Map<string, string>;
  rebuild(docs: AsyncIterable<MemoryDoc>): Promise<void>;
  upsert(docs: MemoryDoc[]): Promise<void> | void;
  remove(ids: string[]): Promise<void> | void;
  removeTopic(topicId: string): Promise<void> | void;
  /** The first available mode is the default. */
  modes(): MemorySearchMode[];
  /** Apply authorId before ranking and graph expansion. Otherwise the runtime uses exact search for author queries. */
  readonly supportsAuthor?: boolean;
  search(query: string, opts: MemorySearchFilters): Promise<MemorySearchResult<RankedDoc>>;
  status(): MemoryEngineStatus;
  onTurnEnded?(payload: { turn: TurnRecord; message?: Message }): Promise<void> | void;
}

export interface NoteInput {
  text: string;
  title?: string;
  tags?: string[];
}

export interface NoteSaveInput extends NoteInput {
  topicId: string | null;
  who: string;
  authorId?: string;
  source?: NoteSource;
}

export interface MemoryNote extends NoteInput {
  authorId?: string;
  id: string;
  tags: string[];
  topicId: string | null;
  who: string;
  at: number;
  updatedAt: number;
  version: number;
  state: NoteState;
  source?: NoteSource;
  reason?: string;
  replacedBy?: string;
}

/** A note as listed: its own fields and where it came from. Its topic's title and state come from the topic. */
export type NoteItem = MemoryNote & { where: MemoryWhere };
export type NoteRead = NoteItem & { history?: MemoryNote[] };

export type NotePatch = Partial<NoteInput & Pick<MemoryNote, 'state' | 'reason' | 'replacedBy'>> & { baseVersion?: number };
export interface NoteQuery {
  scope?: MemoryScope;
  topicId?: string;
  state?: NoteState;
  limit?: number;
}

export interface NotesService {
  /** Read a live note by ID (excluding soft-deleted topics). */
  get(id: string): MemoryNote | undefined;
  /** Read a live note with display location and optional version history. */
  read(id: string, opts?: { history?: boolean }): NoteRead | undefined;
  /** Raw notes stored for one live topic (`null` for global notes). */
  forTopic(topicId: string | null): MemoryNote[];
  /** List notes across `all`, `topic`, or `subtree`, newest updated first. */
  list(opts?: NoteQuery): NoteItem[];
  /** Append a new active note (v1) and emit `note.changed`. */
  add(input: NoteSaveInput): MemoryNote;
  /** Incrementally update or retire a note; emits `note.changed` when version advances. */
  update(id: string, patch: NotePatch): { conflict: boolean; note: MemoryNote };
  /** Permanently remove a note and its archived history; emits `note.removed` when found. */
  remove(id: string): boolean;
}

export type MemoryRead = MemoryDoc & {
  where: MemoryWhere;
  context?: { before?: MemoryDoc; after?: MemoryDoc };
  history?: MemoryNote[];
  note?: MemoryNote;
};

export interface MemoryStatus {
  plugin: string;
  engineId: string;
  title: string;
  about: string;
  modes: MemorySearchMode[];
  engine?: MemoryEngineStatus;
  counts: Record<MemoryKind, number>;
  sync: { state: 'syncing' | 'ready' | 'error'; error?: string; syncedAt?: number; rebuiltAt?: number };
}

export interface MemoryService {
  search(query: string, opts?: MemorySearchOpts): Promise<MemorySearchResult>;
  get(id: string, opts?: { context?: boolean; history?: boolean }): Promise<MemoryRead | undefined>;
  rebuild(): Promise<void>;
  status(): Promise<MemoryStatus>;
}

export interface MemorySourceDoc {
  id: string;
  title: string;
  text: string;
  rowIds?: string[];
  rowAddresses?: Record<string, string>;
  rowAnchors?: Record<string, { title: string; at: number }>;
  rowMessages?: string[];
}

export interface MemorySource {
  /** The provider's existing domain event that signals a change to its indexed documents. */
  event?: { [K in keyof Events]: Events[K] extends { topicIds: string[] } | { topicId: string } ? K : never }[keyof Events];
  /** Topics affected by a change on `sourceTopicId`, or all topics with content when omitted. */
  topics?(sourceTopicId?: string): Iterable<string>;
  /** Documents contributed by this provider for one topic. */
  docs(topicId: string): MemorySourceDoc[] | Promise<MemorySourceDoc[]>;
}

/** Where plugins contribute pages to the active memory implementation; it moves with whichever one is active. */
export interface MemorySourcesRegistry {
  register(source: MemorySource): Disposer;
}

declare module '../runtime/runtime.ts' {
  interface Services {
    notes: NotesService;
    'memory.sources': MemorySourcesRegistry;
  }
  interface Events {
    'note.changed': { note: MemoryNote };
    'note.removed': { note: MemoryNote };
  }
  interface Capabilities {
    memory: MemoryService;
  }
}

// Model families and reported turn models.
export type ModelFamilyResolver = (model: string) => readonly string[] | null | undefined;

export interface MemberModelInfo {
  model: string;
  turnId: string;
  at: number;
}

export interface ModelsService {
  familiesOf(model: string | null | undefined): string[];
  memberModel(memberId: string): MemberModelInfo | null;
  turnModel(turnId: string): string | null;
  /** Resolve the model to check for co-signing/review: reported turn model > configured member model > latest reported turn model. */
  effectiveModel(memberId: string, turnId?: string): string | null;
}

export interface ModelProfilesService {
  rebuild(since?: number): Promise<{ count: number; sources: Record<string, boolean> }>;
  checkExpiry(now?: number): Promise<{ demoted: { key: string; kind: 'model' | 'client'; count: number }[] }>;
  checkWakeup(now?: number): Promise<{ woke: { model: string; memberId: string; reason: string; messageId: string }[]; deferred: string[] }>;
}

declare module '../runtime/runtime.ts' {
  interface Services {
    models: ModelsService;
    modelProfiles: ModelProfilesService;
  }
  interface Capabilities {
    'model-family': ModelFamilyResolver;
  }
  interface Events {
    'profiles.changed': { topicId: string; key?: string; kind?: 'model' | 'client' };
  }
}
