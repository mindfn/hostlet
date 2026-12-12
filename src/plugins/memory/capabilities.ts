import { HttpError } from 'hostlet/sdk';
import type { Ctx, Disposer, MemoryEngine, MemoryEngineCapabilities } from 'hostlet/sdk';

type WhileActive = <T>(engine: MemoryEngine, run: () => T) => Promise<T>;

/** The engine hook lists candidates. Only a synchronized candidate owns registrations. */
export function engineCapabilities(ctx: Ctx, whileActive: WhileActive) {
  const entry = ctx.get('entry');
  const declarations = new WeakMap<MemoryEngine, MemoryEngineCapabilities & { owner: string }>();
  let mounted: { engine: MemoryEngine; skillsDir?: string; disposers: Disposer[]; mountPanel?: () => void } | undefined;
  ctx.on('console.ready', () => mounted?.mountPanel?.());
  let releasing: Promise<void> | undefined;

  async function dispose(disposers: Disposer[]): Promise<void> {
    // Drop all synchronous routes and tools before an asynchronous cleanup can yield.
    await Promise.all(disposers.reverse().map(async (release) => {
      try { await release(); }
      catch (error) { ctx.runtime.onError('memory engine capability cleanup', error); }
    }));
  }

  function withdraw() {
    const previous = mounted;
    mounted = undefined;
    if (previous) {
      releasing = dispose(previous.disposers);
      if (previous.skillsDir) ctx.runtime.emit('skills.changed', { kind: 'sources' });
    }
    return releasing;
  }

  function registerEngine(owner: Ctx, engine: MemoryEngine, caps: MemoryEngineCapabilities = {}) {
    declarations.set(engine, { ...caps, owner: owner.name });
    owner.effect(() => {
      declarations.delete(engine);
      if (mounted?.engine === engine) return withdraw();
    });
    owner.hook('memory.engines', () => engine);
    if (caps.skillsDir) owner.hook('skills.dirs', () => mounted?.engine === engine ? caps.skillsDir : undefined);
  }

  async function publish(engine: MemoryEngine) {
    await releasing;
    const caps = declarations.get(engine);
    if (!caps || mounted?.engine === engine) return;
    const activation: NonNullable<typeof mounted> = { engine, skillsDir: caps.skillsDir, disposers: [] };
    const effect = (release: Disposer) => { activation.disposers.push(release); };
    try {
      caps.register?.({
        effect,
        group: (name, about) => effect(entry.group(name, about)),
        op: (decl) => effect(entry.op({ ...decl, run: (args, caller) => whileActive(engine, () => {
          if (mounted !== activation) throw new HttpError(409, '记忆引擎已切换，请刷新后再试');
          return decl.run(args, caller);
        }) })),
      });
      const panel = caps.panel;
      if (panel) {
        let unmount: Disposer | undefined;
        activation.mountPanel = () => {
          unmount = ctx.get('console').register(caps.owner, panel.fragment);
        };
        effect(() => unmount?.());
        if (ctx.runtime.has('console')) activation.mountPanel();
      }
      mounted = activation;
      if (caps.skillsDir) ctx.runtime.emit('skills.changed', { kind: 'sources' });
    } catch (error) {
      await dispose(activation.disposers);
      throw error;
    }
  }

  function panel(engine: MemoryEngine) {
    return mounted?.engine === engine ? declarations.get(engine)?.panel?.view : undefined;
  }
  return { registerEngine, publish, withdraw, panel };
}
