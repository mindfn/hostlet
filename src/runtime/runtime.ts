import { AsyncLocalStorage } from 'node:async_hooks';
import { CAPABILITY_GROUPS, capabilityGroup, type CapabilityGroup } from '../sdk/capability-groups.ts';
import {
  STAMP_OWNER,
  type HookEntry, type LifecycleHook, type PhaseInfo, type PhaseInjection, type StampableContext,
} from '../sdk/hooks.ts';

/** Service name → service type. Modules extend it by declaration merging. */
export type SpanAttributes = Record<string, string | number | boolean>;
/** The provider owns timing, asynchronous context and propagation. Without it the callback runs directly. */
export type Span = <T>(name: string, attributes: SpanAttributes, run: () => T, traceparent?: string) => T;
/** Duration-only recording can observe selected boundaries without creating a trace context. */
export type Measurement = <T>(attributes: SpanAttributes, run: () => T, traceparent?: string) => T;
export interface Services { spans: Span; measurements: Readonly<Partial<Record<string, Measurement>>> }
/** Observed events: name → payload. Listeners cannot change the outcome. */
export interface Events {
  /** All initial host.ready callbacks have settled. */
  'host.started': Record<string, never>;
  /** One boot snapshot, including packages which failed before start. */
  'plugins.settled': { failed: { name: string; error: string }[] };
  /** The host is closing, before plugin teardown can stop their instances. */
  'host.stopping': Record<string, never>;
  /** A plugin added or withdrew an implementation for a declared capability group. */
  'capability.changed': { group: string; plugin: string; kind: 'added' | 'removed'; value: unknown };
}
/** Capability group name → implementation value type. Modules extend it by declaration merging. */
export interface Capabilities {}
export interface CapabilityEntry<K extends keyof Capabilities & string = keyof Capabilities & string> {
  readonly plugin: string;
  readonly value: Capabilities[K];
}
/** Serial hooks: name → [input, what one listener may return]. Used for horizontal extension points and `host.ready`. */
export interface Hooks {
  /** The initial plugins and their hooks have all been restored. */
  'host.ready': [Record<string, never>, void];
}

/** Pipeline lifecycle phases: phase name → mutable Context type. Executed serially with `await`. */
export interface PipelinePhases {}
/** Event lifecycle phases: phase name → Context type. Dispatched synchronously in order; Promises are error-isolated and never awaited. */
export interface EventPhases {}
export type LifecyclePhases = PipelinePhases & EventPhases;
export type PipelinePhase = keyof PipelinePhases & string;
export type EventPhase = keyof EventPhases & string;
export type LifecyclePhase = keyof LifecyclePhases & string;

export type Disposer = () => void | Promise<void>;

/** Something a person can do, described as data for the console: ask for these fields, then call this route with them. */
export interface Action {
  label: string;
  /** Drawn as this icon alone (the label is then its tooltip). */
  icon?: string;
  /** `dir`: the value is a directory, chosen by browsing. */
  ask?: { id: string; label: string; value?: string; area?: boolean; req?: boolean; dir?: boolean; /** Pairs of value and label. */ options?: string[][]; help?: string }[];
  call: { method: string; path: string; body?: Record<string, unknown> };
  danger?: boolean;
}

export interface Plugin {
  name: string;
  /** For people: what it is called, what it adds, and which kind of extension it is (shown where plugins are listed). */
  title?: string;
  about?: string;
  group?: string;
  /** Named icon, console asset path (`/clients/...`), or absolute path of a package image file. */
  icon?: string;
  /** What the owner should know before switching it off; asked as a confirmation. */
  caution?: string;
  /** Core plugins cannot be unloaded while the host runs. */
  core?: boolean;
  /** Capability group IDs declared by this plugin (populated from `plugin.yaml` by the package loader). */
  implements?: readonly string[];
  /** MCP server names declared in `plugin.yaml` (populated by the package loader); reserved while it is off. */
  mcpServers?: readonly string[];
  /** Per-topic switch resolved from the package declaration and its installation source. */
  topicSwitch?: boolean | { default?: boolean; labels?: string[] };
  start(ctx: Ctx): void | Promise<void>;
  stop?(opts: { force: boolean }): void | Promise<void>;
}

export interface PluginInfo {
  name: string;
  title?: string;
  about?: string;
  group?: string;
  icon?: string;
  caution?: string;
  core: boolean;
  implements?: string[];
  mcpServers?: string[];
  topicSwitch?: true;
  topicCap?: { default?: boolean; labels?: string[] };
  state: 'starting' | 'started' | 'failed' | 'stopped';
  provides: string[];
  error?: string;
}

/** Who asked for a service. `live` stays true while the plugin run that asked is still on (false once it stops or reloads). */
export interface ServiceCaller {
  name: string;
  core: boolean;
  live: () => boolean;
}

interface Entry {
  plugin: Plugin;
  /** Reads the plugin's code again and gives the plugin as it is now: used each time the plugin is switched on. */
  source?: () => Promise<Plugin>;
  state: 'starting' | 'started' | 'failed' | 'stopped';
  disposers: Disposer[];
  provides: string[];
  error?: string;
  ctx?: Ctx;
}

// Effects created in a service callback have two lifetimes: consumer and service.
// A late continuation must never attach to a subsequent activation.
interface Binding { owner: Ctx; effects: Set<Disposer>; closed: boolean }
const binding = new AsyncLocalStorage<Binding>();
interface Watch { attach(): void; detach(): Promise<void> }

/** What a plugin gets in `start`. Everything registered through it is undone when the plugin unloads. */
export class Ctx {
  readonly runtime: Runtime;
  private readonly entry: Entry;

  constructor(runtime: Runtime, entry: Entry) {
    this.runtime = runtime;
    this.entry = entry;
  }

  get name(): string { return this.entry.plugin.name; }

  provide<K extends keyof Services & string>(
    name: K,
    service: Services[K],
    view?: (caller: ServiceCaller) => Services[K],
  ): void {
    if (!this.active) throw new Error(`plugin no longer active: ${this.name}`);
    this.effect(this.runtime._provide(name, service, this.entry, view));
  }

  get active(): boolean {
    const scope = binding.getStore();
    return this.entry.ctx === this && !(scope?.owner === this && scope.closed);
  }

  /** Only core services live for the entire host lifetime. */
  get<K extends keyof Services & string>(name: K): Services[K] {
    return this.runtime._getFor(name, this.entry, true);
  }

  /** Bind while the provider is live. Without a callback, take a snapshot for a single operation. */
  when<K extends keyof Services & string>(name: K): Services[K] | undefined;
  when<K extends keyof Services & string>(name: K, use: (value: Services[K]) => void | Disposer | Promise<void | Disposer>): Disposer;
  when<K extends keyof Services & string>(name: K, use?: (value: Services[K]) => void | Disposer | Promise<void | Disposer>) {
    if (!use) return this.active && this.runtime.has(name) ? this.runtime._getFor(name, this.entry) : undefined;
    if (!this.active) return () => {};
    let scope: Binding | undefined;
    const watch: Watch = {
      attach: () => {
        if (scope || !this.active || !this.runtime.has(name)) return;
        const current: Binding = { owner: this, effects: new Set(), closed: false };
        scope = current;
        const fail = (error: unknown) => {
          if (scope === current) void watch.detach();
          this.runtime.onError(`when ${name} in ${this.name}`, error);
        };
        binding.run(current, () => {
          try {
            const result = use(this.runtime._getFor(name, this.entry));
            if (result instanceof Promise) void result.then((off) => { if (off) this.effect(off); }).catch(fail);
            else if (result) this.effect(result);
          } catch (error) { fail(error); }
        });
      },
      detach: async () => {
        if (!scope) return;
        const current = scope;
        scope = undefined;
        current.closed = true;
        await this.runtime._dispose([...current.effects], this.name);
      },
    };
    const off = this.runtime._watch(name, watch);
    this.effect(off);
    return off;
  }

  /** Observe an event. Returns a disposer for early unsubscription; still undone automatically on unload. */
  on<K extends keyof Events & string>(event: K, fn: (payload: Events[K]) => unknown): Disposer;
  on(event: string, fn: (payload: unknown) => unknown): Disposer;
  on(event: string, fn: (payload: any) => unknown): Disposer {
    const off = this.runtime._listen(event, fn as (payload: unknown) => unknown, this.entry);
    const scope = binding.getStore();
    const dispose: Disposer = () => {
      off();
      if (scope?.owner === this) scope.effects.delete(dispose);
      else {
        const at = this.entry.disposers.indexOf(dispose);
        if (at >= 0) this.entry.disposers.splice(at, 1);
      }
    };
    this.effect(dispose);
    return dispose;
  }

  /** Declare a lifecycle phase owned by this core module or plugin. */
  phase<P extends PipelinePhase>(name: P, info: PhaseInfo<'pipeline'>): void;
  phase<P extends EventPhase>(name: P, info: PhaseInfo<'event'>): void;
  phase(name: string, info: PhaseInfo): void {
    this.effect(this.runtime._phase(name, info));
  }

  /** Register a unified lifecycle hook. Automatically withdrawn on plugin unload, disable, or reload. */
  use<P extends LifecyclePhase>(hook: LifecycleHook<P>): Disposer {
    if (!this.active) throw new Error(`plugin no longer active: ${this.name}`);
    const off = this.runtime._use(hook, this.entry);
    const scope = binding.getStore();
    const dispose: Disposer = () => {
      off();
      if (scope?.owner === this) scope.effects.delete(dispose);
      else {
        const at = this.entry.disposers.indexOf(dispose);
        if (at >= 0) this.entry.disposers.splice(at, 1);
      }
    };
    this.effect(dispose);
    return dispose;
  }

  hook<K extends keyof Hooks & string>(
    name: K,
    fn: (input: HookIn<K>) => HookOut<K> | undefined | Promise<HookOut<K> | undefined>,
    options?: { order: number },
  ): void {
    // Metadata belongs to the registration, even when two plugins reuse the same function.
    this.effect(this.runtime._listen(`hook:${name}`, (payload) => fn(payload as HookIn<K>), this.entry, options?.order));
  }

  /** Register an implementation for a declared capability group. Automatically withdrawn on unload or disable. */
  implement<K extends keyof Capabilities & string>(group: K, value: Capabilities[K]): Disposer {
    if (!this.active) throw new Error(`plugin no longer active: ${this.name}`);
    const off = this.runtime._implement(group, value, this.entry);
    const dispose: Disposer = () => {
      off();
      const at = this.entry.disposers.indexOf(dispose);
      if (at >= 0) this.entry.disposers.splice(at, 1);
    };
    this.effect(dispose);
    return dispose;
  }

  /** Validate implementations added to a capability group before they enter the runtime registry. */
  guardCapability<K extends keyof Capabilities & string>(group: K, validate: (value: Capabilities[K], plugin: string) => void): void {
    if (!this.active) throw new Error(`plugin no longer active: ${this.name}`);
    this.effect(this.runtime._guardCapability(group, validate as (value: unknown, plugin: string) => void));
  }

  /** Track a disposer returned by a service's register call (route, tool, adapter, console fragment …). */
  effect(dispose: Disposer): void {
    const scope = binding.getStore();
    if (!this.active) void this.runtime._dispose([dispose], this.name);
    else if (scope?.owner === this) scope.effects.add(dispose);
    else this.entry.disposers.push(dispose);
  }
}

type HookIn<K extends keyof Hooks> = Hooks[K] extends [infer I, unknown] ? I : never;
type HookOut<K extends keyof Hooks> = Hooks[K] extends [unknown, infer O] ? O : never;

export class Runtime {
  startTimeoutMs = 30_000;
  private started = false;
  private readonly watches = new Map<string, Set<Watch>>();
  private readonly entries = new Map<string, Entry>();
  private readonly services = new Map<string, { value: unknown; owner: Entry; view?: (caller: ServiceCaller) => unknown }>();
  private readonly capabilities = new Map<string, { plugin: string; value: unknown }[]>();
  private readonly capabilityGuards = new Map<string, ((value: unknown, plugin: string) => void)[]>();
  private capabilityGroups: Readonly<Record<string, CapabilityGroup>> = CAPABILITY_GROUPS;
  private readonly listeners = new Map<string, ((payload: unknown) => unknown)[]>();
  private readonly hookOwners = new WeakMap<(payload: unknown) => unknown, Entry>();
  private readonly hookOrder = new WeakMap<(payload: unknown) => unknown, number>();
  private readonly phases = new Map<string, PhaseInfo>();
  private readonly phaseHooks = new Map<string, { hook: LifecycleHook<any>; owner: Entry; seq: number }[]>();
  private phaseRegSeq = 0;
  onError: (where: string, error: unknown) => void = (where, error) => console.error(`[runtime] ${where}`, error);

  span<T>(name: string, attributes: SpanAttributes, run: () => T, traceparent?: string): T {
    const provider = this.services.get('spans')?.value as Span | undefined;
    const measurements = this.services.get('measurements')?.value as Services['measurements'] | undefined;
    const observe = measurements && Object.hasOwn(measurements, name) ? measurements[name] : undefined;
    if (observe) return observe(attributes, provider ? () => provider(name, attributes, run, traceparent) : run, traceparent);
    return provider ? provider(name, attributes, run, traceparent) : run();
  }

  get ready(): boolean { return this.started; }

  async finishStart(recover?: (failed: ReadonlySet<string>) => Promise<ReadonlySet<string>>): Promise<void> {
    if (this.started) return;
    this.started = true;
    let failed = await this.runReady();
    // Only newly activated standbys need their own ready hooks. Never replay healthy plugins.
    while (failed.size && recover) {
      const activated = await recover(failed);
      if (!activated.size) break;
      failed = await this.runReady(activated);
    }
    this.emit('host.started', {});
  }

  private async runReady(only?: ReadonlySet<string>) {
    const failed = new Set<string>();
    await Promise.all([...(this.listeners.get('hook:host.ready') ?? [])].map(async (fn) => {
      const entry = this.hookOwners.get(fn);
      if (!entry || (only && !only.has(entry.plugin.name))) return;
      const ctx = entry.ctx;
      if (!ctx) return;
      try {
        await this.bounded('host.ready', () =>
          this.span('hook.dispatch', { hook: 'host.ready', plugin: ctx.name }, () => fn({})));
      } catch (error) {
        if (entry.plugin.core) this.onError(`host.ready in ${ctx.name}`, error);
        else if (entry.ctx === ctx) {
          failed.add(ctx.name);
          await this.fail(entry, ctx, 'host.ready', error);
        }
      }
    }));
    return failed;
  }

  /** Each load owns only this plugin's start. */
  async load(plugin: Plugin, opts: { stopped?: boolean; source?: () => Promise<Plugin> } = {}): Promise<void> {
    if (this.entries.has(plugin.name)) throw new Error(`plugin already loaded: ${plugin.name}`);
    const entry: Entry = { plugin, source: opts.source, state: 'stopped', disposers: [], provides: [] };
    this.entries.set(plugin.name, entry);
    if (!opts.stopped) await this.start(entry);
  }

  /** Switch a plugin off: it stops, what it registered is undone, and it stays known. */
  async disable(name: string): Promise<void> {
    const entry = this.entries.get(name);
    if (!entry) throw new Error(`no such plugin: ${name}`);
    if (entry.plugin.core) throw new Error(`core plugin cannot be switched off: ${name}`);
    await this.stopEntry(entry, true);
    entry.state = 'stopped';
  }

  /** Enabling re-reads installed code. */
  async enable(name: string): Promise<void> {
    const entry = this.entries.get(name);
    if (!entry) throw new Error(`no such plugin: ${name}`);
    if (entry.state === 'started' || entry.state === 'starting') return;
    if (entry.source) {
      const fresh = await entry.source();
      if (fresh.name !== name) throw new Error(`the code now names itself ${fresh.name}, not ${name}`);
      entry.plugin = fresh;
    }
    await this.start(entry);
  }

  private readonly reloading = new Set<Promise<void>>();

  /**
   * Read the plugin's code again, then stop it and start the new code: the window without it is only the
   * stop-and-start in between. A plugin whose new code cannot be read keeps running as it is.
   */
  async reload(name: string): Promise<void> {
    const doing = (async () => {
      const entry = this.entries.get(name);
      if (!entry) throw new Error(`no such plugin: ${name}`);
      if (entry.plugin.core) throw new Error(`core plugin cannot be switched off: ${name}`);
      const fresh = entry.source ? await entry.source() : entry.plugin;
      if (fresh.name !== name) throw new Error(`the code now names itself ${fresh.name}, not ${name}`);
      await this.stopEntry(entry, true);
      entry.plugin = fresh;
      await this.start(entry);
    })();
    this.reloading.add(doing);
    try {
      return await doing;
    } finally {
      this.reloading.delete(doing);
    }
  }

  /** Wait for the plugin reloads in flight to settle, one way or the other: for when a needed registration is absent right now, before deciding it is gone. */
  async reloaded(): Promise<void> {
    while (this.reloading.size) await Promise.allSettled([...this.reloading]);
  }

  /** Unload this plugin, leaving consumers running. */
  async unload(name: string, opts: { force?: boolean } = {}): Promise<void> {
    const entry = this.entries.get(name);
    if (!entry) return;
    if (entry.plugin.core && !opts.force) throw new Error(`core plugin cannot be unloaded: ${name}`);
    await this.stopEntry(entry, opts.force ?? false);
    this.entries.delete(name);
  }

  /** Stop everything in reverse start order (host shutdown). */
  async shutdown(force = false): Promise<void> {
    this.emit('host.stopping', {});
    for (const entry of [...this.entries.values()].reverse()) await this.stopEntry(entry, force);
    this.entries.clear();
  }

  get<K extends keyof Services & string>(name: K): Services[K] {
    const found = this.services.get(name);
    if (!found) throw new Error(`service not available: ${name}`);
    return found.value as Services[K];
  }

  has(name: string): boolean {
    return this.services.get(name)?.owner.state === 'started';
  }

  setCapabilityGroups(groups: Readonly<Record<string, CapabilityGroup>>): void {
    this.capabilityGroups = groups;
  }

  /** All active implementations registered for a capability group, in registration order. */
  implementations<K extends keyof Capabilities & string>(group: K): readonly CapabilityEntry<K>[] {
    return (this.capabilities.get(group) ?? []).slice() as CapabilityEntry<K>[];
  }

  /** The active implementation for a unique capability group (or the latest registered entry). */
  implementation<K extends keyof Capabilities & string>(group: K): CapabilityEntry<K> | undefined {
    const list = this.capabilities.get(group);
    return list?.at(-1) as CapabilityEntry<K> | undefined;
  }

  _guardCapability(group: string, validate: (value: unknown, plugin: string) => void): Disposer {
    const list = this.capabilityGuards.get(group) ?? [];
    list.push(validate);
    this.capabilityGuards.set(group, list);
    return () => {
      const at = list.indexOf(validate);
      if (at >= 0) list.splice(at, 1);
      if (!list.length) this.capabilityGuards.delete(group);
    };
  }

  _implement(group: string, value: unknown, owner: Entry): Disposer {
    const spec = capabilityGroup(group, this.capabilityGroups);
    if (!spec) throw new Error(`未声明的能力组：${group}`);
    if (owner.plugin.implements !== undefined && !owner.plugin.implements.includes(group)) {
      throw new Error(`插件 ${owner.plugin.name} 未在 plugin.yaml 中声明 implements: [${group}]`);
    }
    const list = this.capabilities.get(group) ?? [];
    if (spec.cardinality === 'unique' && list.length > 0) {
      throw new Error(`能力组「${group}」同一时刻只能有一个实现（当前已有 ${list[0]!.plugin}）`);
    }
    for (const guard of this.capabilityGuards.get(group) ?? []) guard(value, owner.plugin.name);
    const record = { plugin: owner.plugin.name, value };
    list.push(record);
    this.capabilities.set(group, list);
    this.emit('capability.changed', { group, plugin: owner.plugin.name, kind: 'added', value });
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      const at = list.indexOf(record);
      if (at < 0) return;
      list.splice(at, 1);
      if (!list.length) this.capabilities.delete(group);
      this.emit('capability.changed', { group, plugin: owner.plugin.name, kind: 'removed', value });
    };
  }

  /** Resolve registration ownership from the live entry, including when the service is called directly. */
  ownerOf(ctx: Ctx): Pick<Plugin, 'name' | 'icon'> {
    const entry = this.entries.get(ctx.name);
    if (entry?.ctx !== ctx) throw new Error('插件成员需要由已启动的插件登记');
    const { name, icon } = entry.plugin;
    return { name, icon };
  }

  emit<K extends keyof Events & string>(event: K, payload: Events[K]): void {
    for (const fn of [...(this.listeners.get(event) ?? [])]) {
      try {
        const result = this.span('event.dispatch', { event, plugin: this.hookOwners.get(fn)?.plugin.name ?? 'host' }, () => fn(payload));
        if (result instanceof Promise) void result.catch((error) => this.onError(`listener of ${event}`, error));
      } catch (error) {
        this.onError(`listener of ${event}`, error);
      }
    }
  }

  /** Run a hook's listeners in order and collect what they returned. */
  async serial<K extends keyof Hooks & string>(name: K, input: HookIn<K>): Promise<HookOut<K>[]> {
    return (await this.serialBy(name, input)).map((x) => x.value);
  }

  /** Whether any listener, or one owned by the given plugin, currently contributes. */
  hasHook(name: keyof Hooks & string, plugin?: string): boolean {
    return (this.listeners.get('hook:' + name) ?? []).some((fn) => plugin === undefined || this.hookOwners.get(fn)?.plugin.name === plugin);
  }

  private hookListeners(name: string) {
    return [...(this.listeners.get(`hook:${name}`) ?? [])];
  }

  /** The same, with the plugin each answer came from. A named read visits only that contributor. */
  async serialBy<K extends keyof Hooks & string>(
    name: K,
    input: HookIn<K>,
    plugin?: string,
    opts?: { isolate?: boolean },
  ): Promise<{ plugin: string; title: string; value: HookOut<K> }[]> {
    const out: { plugin: string; title: string; value: HookOut<K> }[] = [];
    for (const fn of this.hookListeners(name)) {
      const owner = this.hookOwners.get(fn)?.plugin;
      if (plugin !== undefined && owner?.name !== plugin) continue;
      try {
        const result = (await this.span('hook.dispatch', { hook: name, plugin: owner?.name ?? 'host' }, () => fn(input))) as HookOut<K> | undefined;
        if (result !== undefined) out.push({ plugin: owner?.name ?? '', title: owner?.title ?? owner?.name ?? '', value: result });
      } catch (error) {
        if (!opts?.isolate) throw error;
        this.onError(`hook ${name} in ${owner?.name ?? 'host'}`, error);
      }
    }
    return out;
  }

  private sortedPhaseHooks(phase: string) {
    const list = [...(this.phaseHooks.get(phase) ?? [])];
    list.sort((a, b) => {
      const byOrder = (a.hook.order ?? 0) - (b.hook.order ?? 0);
      if (byOrder) return byOrder;
      const left = a.owner.plugin.name;
      const right = b.owner.plugin.name;
      if (left !== right) return left < right ? -1 : 1;
      return a.seq - b.seq;
    });
    return list;
  }

  /** Execute a pipeline lifecycle phase serially with `await`, mutating `context` in place. */
  async runPipeline<P extends PipelinePhase>(phase: P, context: PipelinePhases[P]): Promise<void> {
    const isolate = this.phases.get(phase)?.isolate === true;
    const stamp = context && typeof context === 'object' && STAMP_OWNER in context
      ? (context as unknown as StampableContext)[STAMP_OWNER]
      : undefined;
    for (const { hook, owner } of this.sortedPhaseHooks(phase)) {
      const plugin = owner.plugin.name;
      try {
        await this.span('hook.dispatch', { hook: phase, plugin }, () => hook.handle(context));
      } catch (error) {
        if (!isolate) throw error;
        this.onError(`hook ${phase} in ${plugin}`, error);
      } finally {
        stamp?.call(context, plugin);
      }
    }
  }

  /**
   * Dispatch an event lifecycle phase synchronously in deterministic order so hooks can make sync decisions
   * (e.g. `followUp`, `hold`). Returned Promises are error-isolated via `onError` and never awaited.
   */
  emitPhase<P extends EventPhase>(phase: P, context: EventPhases[P]): void {
    for (const { hook, owner } of this.sortedPhaseHooks(phase)) {
      const plugin = owner.plugin.name;
      try {
        const result = this.span('event.dispatch', { event: phase, plugin }, () => hook.handle(context));
        if (result instanceof Promise) void result.catch((error) => this.onError(`hook ${phase} in ${plugin}`, error));
      } catch (error) {
        this.onError(`hook ${phase} in ${plugin}`, error);
      }
    }
  }

  /** Whether any lifecycle hook, or one owned by the given plugin, is registered on `phase`. */
  hasPhaseHook(phase: LifecyclePhase, plugin?: string): boolean {
    return (this.phaseHooks.get(phase) ?? []).some((rec) => plugin === undefined || rec.owner.plugin.name === plugin);
  }

  /**
   * Every declared lifecycle phase with the hooks registered there, inspected via each hook's `get()`.
   * Failures inside `get()` are isolated per hook so one broken plugin never breaks `/api/hooks`.
   */
  injections(): PhaseInjection[] {
    return [...this.phases.entries()]
      .sort((a, b) => a[1].order - b[1].order)
      .map(([name, info]) => {
        const by: HookEntry[] = [];
        for (const { hook, owner } of this.sortedPhaseHooks(name)) {
          try {
            const meta = hook.get();
            by.push({
              plugin: owner.plugin.name,
              pluginTitle: owner.plugin.title ?? owner.plugin.name,
              ...(hook.order !== undefined ? { order: hook.order } : {}),
              title: meta.title,
              ...(meta.when !== undefined ? { when: meta.when } : {}),
              ...(meta.content !== undefined ? { content: meta.content } : {}),
              ...(meta.actions !== undefined ? { actions: meta.actions } : {}),
            });
          } catch (error) {
            this.onError(`hook get() for ${name} in ${owner.plugin.name}`, error);
          }
        }
        return {
          name,
          title: info.title,
          group: info.group,
          about: info.about,
          order: info.order,
          mode: info.mode,
          by,
        };
      });
  }

  _phase(name: string, info: PhaseInfo): Disposer {
    this.phases.set(name, info);
    return () => void this.phases.delete(name);
  }

  _use(hook: LifecycleHook<any>, owner: Entry): Disposer {
    const list = this.phaseHooks.get(hook.phase) ?? [];
    const record = { hook, owner, seq: ++this.phaseRegSeq };
    list.push(record);
    this.phaseHooks.set(hook.phase, list);
    return () => {
      const at = list.indexOf(record);
      if (at >= 0) list.splice(at, 1);
      if (!list.length) this.phaseHooks.delete(hook.phase);
    };
  }

  list(): PluginInfo[] {
    return [...this.entries.values()].map((entry) => ({
      name: entry.plugin.name,
      ...(entry.plugin.title ? { title: entry.plugin.title } : {}),
      ...(entry.plugin.about ? { about: entry.plugin.about } : {}),
      ...(entry.plugin.group ? { group: entry.plugin.group } : {}),
      ...(entry.plugin.icon ? { icon: entry.plugin.icon } : {}),
      ...(entry.plugin.caution ? { caution: entry.plugin.caution } : {}),
      core: entry.plugin.core ?? false,
      ...(entry.plugin.implements?.length ? { implements: [...entry.plugin.implements] } : {}),
      ...(entry.plugin.mcpServers?.length ? { mcpServers: [...entry.plugin.mcpServers] } : {}),
      ...(!entry.plugin.core && entry.plugin.topicSwitch ? { topicSwitch: true } : {}),
      ...(!entry.plugin.core && typeof entry.plugin.topicSwitch === 'object' ? { topicCap: entry.plugin.topicSwitch } : {}),
      state: entry.state,
      provides: entry.provides,
      ...(entry.error ? { error: entry.error } : {}),
    }));
  }

  _getFor<K extends keyof Services & string>(name: K, caller: Entry, coreOnly = false): Services[K] {
    const found = this.services.get(name);
    if (!found) throw new Error(`service not available: ${name}`);
    if (coreOnly && !found.owner.plugin.core) throw new Error(`use ctx.when for plugin service: ${name}`);
    if (!found.view) return found.value as Services[K];
    const ctx = caller.ctx;
    const live = () => caller.ctx === ctx && (caller.state === 'starting' || caller.state === 'started');
    return found.view({ name: caller.plugin.name, core: caller.plugin.core ?? false, live }) as Services[K];
  }

  _provide(name: string, value: unknown, owner: Entry, view?: (caller: ServiceCaller) => unknown): Disposer {
    if (this.services.has(name)) throw new Error(`service already provided: ${name}`);
    this.services.set(name, { value, owner, ...(view ? { view } : {}) });
    owner.provides.push(name);
    if (owner.state === 'started') this.publish(name);
    return async () => {
      if (this.services.get(name)?.owner !== owner) return;
      this.services.delete(name);
      owner.provides.splice(owner.provides.indexOf(name), 1);
      await Promise.all([...(this.watches.get(name) ?? [])].map((watch) => watch.detach()));
    };
  }

  _watch(name: string, watch: Watch): Disposer {
    const set = this.watches.get(name) ?? new Set<Watch>();
    this.watches.set(name, set);
    set.add(watch);
    watch.attach();
    return () => {
      if (!set.delete(watch)) return;
      if (!set.size) this.watches.delete(name);
      return watch.detach();
    };
  }

  private publish(name: string) {
    for (const watch of [...(this.watches.get(name) ?? [])]) watch.attach();
  }

  _listen(key: string, fn: (payload: unknown) => unknown, owner?: Entry, order?: number): Disposer {
    if (owner) this.hookOwners.set(fn, owner);
    if (order !== undefined) this.hookOrder.set(fn, order);
    const list = this.listeners.get(key) ?? [];
    list.push(fn);
    this.listeners.set(key, list);
    return () => {
      const at = list.indexOf(fn);
      if (at >= 0) list.splice(at, 1);
      if (owner) this.hookOwners.delete(fn);
      if (order !== undefined) this.hookOrder.delete(fn);
    };
  }

  private async bounded(phase: string, run: () => unknown): Promise<void> {
    let timer: ReturnType<typeof setTimeout>;
    const limit = this.startTimeoutMs;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${phase} timed out after ${limit} ms`)), limit);
    });
    try { await Promise.race([run(), deadline]); }
    finally { clearTimeout(timer!); }
  }

  private async start(entry: Entry) {
    delete entry.error;
    entry.state = 'starting';
    const ctx = entry.ctx = new Ctx(this, entry);
    try {
      if (entry.plugin.core) await entry.plugin.start(ctx);
      else await this.bounded('start', () => entry.plugin.start(ctx));
      if (entry.ctx !== ctx) return;
      entry.state = 'started';
      for (const name of [...entry.provides]) this.publish(name);
    } catch (error) {
      await this.fail(entry, ctx, 'start', error);
    }
  }

  private async fail(entry: Entry, ctx: Ctx, phase: string, error: unknown) {
    if (entry.ctx !== ctx) return;
    entry.state = 'failed';
    entry.error = error instanceof Error ? error.message : String(error);
    this.onError(`${phase} of ${ctx.name}`, error);
    await this.undo(entry);
  }

  private async stopEntry(entry: Entry, force: boolean): Promise<void> {
    if (!entry.ctx) return;
    const started = entry.state === 'started';
    entry.state = 'stopped';
    try {
      if (started) await entry.plugin.stop?.({ force });
    } catch (error) {
      this.onError(`stop of ${entry.plugin.name}`, error);
    }
    await this.undo(entry);
  }

  private async undo(entry: Entry): Promise<void> {
    delete entry.ctx;
    await this._dispose(entry.disposers.splice(0), entry.plugin.name);
  }

  async _dispose(effects: Disposer[], name: string) {
    for (const dispose of effects.reverse()) {
      try { await dispose(); }
      catch (error) { this.onError(`dispose in ${name}`, error); }
    }
  }
}
