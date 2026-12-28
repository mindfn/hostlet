import type {
  Action, EventPhase, EventPhases, LifecyclePhase, LifecyclePhases, PipelinePhase, PipelinePhases,
} from '../runtime/runtime.ts';
import type { TopicBaseContext, TopicCapsContext, TopicContext } from '../core/topics.ts';
import type { SessionContext, SessionEndContext, SessionFingerprintEntry } from '../core/instances.ts';
import type { TurnClue, TurnContext, TurnDispatchedContext, TurnEndContext, TurnFailureClaim } from '../core/a2a-types.ts';
import type { HandoffBlockedContext } from '../core/blocked-handoffs.ts';
import type { ToolResultContext, ToolResultNote } from './contracts.ts';

export type {
  EventPhase, EventPhases, LifecyclePhase, LifecyclePhases, PipelinePhase, PipelinePhases,
  TopicBaseContext, TopicCapsContext, TopicContext,
  SessionContext, SessionEndContext, SessionFingerprintEntry,
  TurnClue, TurnContext, TurnDispatchedContext, TurnEndContext, TurnFailureClaim,
  HandoffBlockedContext, ToolResultContext, ToolResultNote,
};

/**
 * Runtime phase constants for the 13 built-in lifecycle phases.
 * Uses `as const satisfies Record<string, LifecyclePhase>` (compatible with Node 24 native
 * `--conditions=source` type-stripping; compile-time verified against `LifecyclePhase`) while
 * keeping `PipelinePhases` / `EventPhases` declaration merging open.
 */
export const Phase = {
  TOPIC_CONTEXT: 'topic.context',
  TOPIC_CAPS: 'topic.caps',
  SESSION_INIT: 'session.init',
  SESSION_MCP: 'session.mcp',
  SESSION_INPUT: 'session.input',
  SESSION_PREPARE: 'session.prepare',
  SESSION_ENDED: 'session.ended',
  TURN_INIT: 'turn.init',
  TURN_CONTEXT: 'turn.context',
  TURN_DISPATCHED: 'turn.dispatched',
  TOOLS_RESULT: 'tools.result',
  TURN_ENDED: 'turn.ended',
  HANDOFF_BLOCKED: 'a2a.handoffBlocked',
} as const satisfies Record<string, LifecyclePhase>;

/**
 * Fixed inspection/preview schema returned by `LifecycleHook.get()`.
 * Ownership (`plugin`, `pluginTitle`) is attached automatically by the runtime.
 */
export interface HookInfo {
  /** One-line description of what this hook adds or does. */
  readonly title: string;
  /** Condition or timing under which this hook applies. */
  readonly when?: string;
  /** Full preview text (verbatim static prompt text or fixed template). */
  readonly content?: string;
  /** Optional interactive console actions (e.g. editing prompts/rules.md). */
  readonly actions?: Action[];
}

/** Execution semantics of a lifecycle phase, fixed by the phase owner at registration time. */
export type PhaseMode = 'pipeline' | 'event';

export interface PhaseInfo<M extends PhaseMode = PhaseMode> {
  readonly title: string;
  readonly group: string;
  readonly about: string;
  readonly order: number;
  readonly mode: M;
  /** Pipeline mode only: isolate per-hook errors via `runtime.onError` instead of aborting the pipeline. */
  readonly isolate?: boolean;
}

/**
 * Unified Lifecycle Hook contract: 3 required members + optional `order`.
 * - `phase`: which lifecycle phase this hook joins (fixes the `context` type and execution mode).
 * - `order?`: optional sort rank (default 0); ALL phases sort deterministically by `(order ?? 0, pluginName, regSeq)`.
 * - `handle(context)`: mutates the shared Context (pipeline) or reacts / records sync decisions (event).
 * - `get()`: required inspection/preview metadata for the Hook Injection page (never returns null).
 */
export interface LifecycleHook<P extends LifecyclePhase = LifecyclePhase> {
  readonly phase: P;
  readonly order?: number;
  handle(context: LifecyclePhases[P]): void | Promise<void>;
  get(): HookInfo;
}

/** Identity helper preserving contextual `context` inference when defining a hook outside `ctx.use(...)`. */
export function defineHook<P extends LifecyclePhase>(hook: LifecycleHook<P>): LifecycleHook<P> {
  return hook;
}

/** One entry returned inside `GET /api/hooks` (`runtime.injections()`). */
export interface HookEntry extends HookInfo {
  readonly plugin: string;
  readonly pluginTitle: string;
  readonly order?: number;
}

export interface PhaseInjection {
  readonly name: string;
  readonly title: string;
  readonly group: string;
  readonly about: string;
  readonly order: number;
  readonly mode: PhaseMode;
  readonly by: HookEntry[];
}

/** One ordered text fragment inside a prompt or turn input pipeline. */
export interface PromptPart {
  /** Plugin or core module ID that added this part (backfilled by runtime after each hook returns). */
  readonly source: string;
  /** Optional stable sub-key within the same source (e.g. 'identity', 'platform-guide', 'rules'). */
  readonly key?: string;
  /** Non-empty fragment text. */
  readonly content: string;
}

export interface PartSelector {
  readonly source: string;
  readonly key?: string;
}

export type PartInsertPosition =
  | number
  | { readonly before: PartSelector }
  | { readonly after: PartSelector };

export interface PartSourceMetric {
  readonly plugin: string;
  readonly chars: number;
  readonly bytes: number;
}

/**
 * Ordered mutable list of prompt fragments.
 * Plugins call `append` / `insert` or read `parts`.
 * Consumers assemble final text with `join()`, freeze read-only snapshots with `snapshot()`,
 * and measure per-source sizes with `measureParts()`.
 */
export interface PartsList {
  readonly parts: readonly PromptPart[];
  readonly isEmpty: boolean;
  /** Append a non-empty fragment; whitespace-only / empty strings are ignored. */
  append(content: string, opts?: { key?: string }): void;
  /** Insert at numeric index (clamped) or relative to `{ before | after }` selector (falls back to end if unmatched). */
  insert(at: PartInsertPosition, content: string, opts?: { key?: string }): void;
  /** Assemble parts in exact order (default separator: '\n\n'). */
  join(separator?: string): string;
  /** Return an immutable frozen copy of the current parts array. */
  snapshot(): readonly PromptPart[];
}

/** Internal per-context backfill symbol invoked by `Runtime.runPipeline` after each hook returns. */
export const STAMP_OWNER = Symbol('hostlet.stampOwner');

export interface StampableContext {
  [STAMP_OWNER](plugin: string): void;
}

export const EMPTY_PARTS: readonly PromptPart[] = Object.freeze([]);

type MutablePart = { source: string; key?: string; content: string };

const matchesSelector = (part: PromptPart, selector: PartSelector): boolean =>
  part.source === selector.source && (selector.key === undefined || part.key === selector.key);

export function createPartsList(initial?: readonly PromptPart[]): PartsList & StampableContext {
  const items: MutablePart[] = [];
  if (initial) {
    for (const part of initial) {
      if (typeof part.content !== 'string' || !part.content.trim()) continue;
      items.push({ source: part.source, ...(part.key !== undefined ? { key: part.key } : {}), content: part.content });
    }
  }
  const list: PartsList & StampableContext = {
    get parts() { return items; },
    get isEmpty() { return items.length === 0; },
    append(content, opts) {
      if (typeof content !== 'string' || !content.trim()) return;
      items.push({ source: '', ...(opts?.key !== undefined ? { key: opts.key } : {}), content });
    },
    insert(at, content, opts) {
      if (typeof content !== 'string' || !content.trim()) return;
      const entry: MutablePart = { source: '', ...(opts?.key !== undefined ? { key: opts.key } : {}), content };
      if (typeof at === 'number') {
        const index = Number.isNaN(at) ? items.length : Math.max(0, Math.min(items.length, Math.trunc(at)));
        items.splice(index, 0, entry);
        return;
      }
      if ('before' in at) {
        const index = items.findIndex((item) => matchesSelector(item, at.before));
        if (index >= 0) items.splice(index, 0, entry);
        else items.push(entry);
        return;
      }
      const index = items.findLastIndex((item) => matchesSelector(item, at.after));
      if (index >= 0) items.splice(index + 1, 0, entry);
      else items.push(entry);
    },
    join(separator = '\n\n') {
      return items.map((part) => part.content).join(separator);
    },
    snapshot() {
      if (!items.length) return EMPTY_PARTS;
      return Object.freeze(items.map((part) => Object.freeze({
        source: part.source,
        ...(part.key !== undefined ? { key: part.key } : {}),
        content: part.content,
      })));
    },
    [STAMP_OWNER](plugin: string) {
      for (const item of items) {
        if (item.source === '') item.source = plugin;
      }
    },
  };
  return list;
}

export function measureParts(parts: readonly PromptPart[], separator = '\n\n'): {
  totalChars: number;
  totalBytes: number;
  byPlugin: PartSourceMetric[];
} {
  const grouped: { plugin: string; text: string }[] = [];
  const indexByPlugin = new Map<string, number>();
  for (const part of parts) {
    const plugin = part.source;
    const idx = indexByPlugin.get(plugin);
    if (idx === undefined) {
      indexByPlugin.set(plugin, grouped.length);
      grouped.push({ plugin, text: part.content });
    } else {
      grouped[idx]!.text = `${grouped[idx]!.text}${separator}${part.content}`;
    }
  }
  const joined = parts.map((part) => part.content).join(separator);
  return {
    totalChars: joined.length,
    totalBytes: Buffer.byteLength(joined, 'utf8'),
    byPlugin: grouped.map(({ plugin, text }) => ({
      plugin,
      chars: text.length,
      bytes: Buffer.byteLength(text, 'utf8'),
    })),
  };
}

/**
 * Collapse consecutive parts from the same source into `[source, text]` pairs for prompt fingerprinting.
 * Keeps Wave 1 digests identical to pre-Wave-1 `session.init` while remaining sensitive to cross-source `insert()`.
 */
export function promptFingerprintRuns(parts: readonly PromptPart[], separator = '\n\n'): [string, string][] {
  const runs: [string, string][] = [];
  for (const part of parts) {
    const last = runs.at(-1);
    if (last && last[0] === part.source) last[1] = `${last[1]}${separator}${part.content}`;
    else runs.push([part.source, part.content]);
  }
  return runs;
}
