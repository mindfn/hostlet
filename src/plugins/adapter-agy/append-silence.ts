import type { Adapter, Instance, InstanceContext, InstanceEvent, TurnInput } from 'hostlet/sdk';

const NO_REPLY = 'NO_REPLY';
/** Punctuation or inline space that can legitimately continue a prose sentence starting with literal `NO_REPLY`. */
const INLINE_CONTINUATION = /^[ \t,.;:!?，。；：！？、）)\]」』"']/;

const isSilenceCandidate = (text: string): boolean => {
  const trimmed = text.trim();
  return trimmed === '' || NO_REPLY.startsWith(trimmed);
};

const isExactSilence = (text: string): boolean => text.trim() === NO_REPLY;

const startsNewPromptAfterSilence = (held: string, delta: string): boolean =>
  held.endsWith('\n')
  || delta.startsWith('\n')
  || (isSilenceCandidate(delta) && delta.trim() !== '')
  || !INLINE_CONTINUATION.test(delta);

type TurnState = {
  turnId: string;
  /** Undecided text at the start of the current prompt segment while it can still be standalone NO_REPLY. */
  held: string | undefined;
  /** An earlier superseded segment produced only standalone NO_REPLY and was dropped at the append boundary. */
  suppressedSilence: boolean;
  emittedText: boolean;
  emittedTool: boolean;
  pendingAppend: boolean;
  /** True when the current append's segment boundary was already consumed by a synchronous same-tick event. */
  boundaryConsumed: boolean;
  appended: boolean;
};

/**
 * In `agy`'s superseding `append` flow, an earlier prompt may finish silently with `NO_REPLY` right before a
 * superseding prompt runs within the same Hostlet turn. Hold only a standalone `NO_REPLY` prefix until the segment
 * either turns into real text, ends the turn, or is superseded by an accepted append.
 */
export function withAgyAppendSilence(adapter: Adapter): Adapter {
  return {
    ...adapter,
    open(ctx: InstanceContext): Instance {
      let state: TurnState | undefined;

      const flushHeld = (active: TurnState) => {
        if (active.held) {
          const delta = active.held;
          active.held = undefined;
          active.emittedText = true;
          ctx.emit({ type: 'text', turn: active.turnId, delta });
        } else {
          active.held = undefined;
        }
      };

      const consumeBoundary = (active: TurnState) => {
        if (active.held !== undefined && isExactSilence(active.held)) {
          active.suppressedSilence = true;
        } else if (active.held) {
          flushHeld(active);
        }
        active.held = '';
      };

      const wrappedCtx: InstanceContext = {
        ...ctx,
        emit(event: InstanceEvent) {
          if (event.type === 'exit') {
            if (state?.held) flushHeld(state);
            state = undefined;
            ctx.emit(event);
            return;
          }
          if (!state || !('turn' in event) || event.turn !== state.turnId) {
            ctx.emit(event);
            return;
          }
          if (event.type === 'text') {
            if (state.held === undefined) {
              state.emittedText = true;
              ctx.emit(event);
              return;
            }
            if ((state.pendingAppend || state.appended) && isExactSilence(state.held)
              && startsNewPromptAfterSilence(state.held, event.delta)) {
              state.suppressedSilence = true;
              state.held = '';
              if (state.pendingAppend) state.boundaryConsumed = true;
            }
            const combined = state.held + event.delta;
            if (isSilenceCandidate(combined)) {
              state.held = combined;
              return;
            }
            state.held = undefined;
            state.emittedText = true;
            ctx.emit({ ...event, delta: combined });
            return;
          }
          if (event.type === 'thinking' || event.type === 'tool') {
            if (event.type === 'tool') state.emittedTool = true;
            if (state.held) {
              if ((state.pendingAppend || state.appended) && isExactSilence(state.held)) {
                state.suppressedSilence = true;
                state.held = '';
                if (state.pendingAppend) state.boundaryConsumed = true;
              } else if (event.type === 'tool') {
                flushHeld(state);
              }
            }
            ctx.emit(event);
            return;
          }
          if (event.type === 'turn_end') {
            if (state.held) {
              flushHeld(state);
            } else if (event.outcome === 'completed' && state.suppressedSilence && !state.emittedText && !state.emittedTool) {
              ctx.emit({ type: 'text', turn: state.turnId, delta: NO_REPLY });
            }
            state = undefined;
            ctx.emit(event);
            return;
          }
          ctx.emit(event);
        },
      };

      const inner = adapter.open(wrappedCtx);
      return {
        get pid() {
          return inner.pid;
        },
        start: (input) => inner.start(input),
        send(input: TurnInput) {
          state = {
            turnId: input.turnId,
            held: '',
            suppressedSilence: false,
            emittedText: false,
            emittedTool: false,
            pendingAppend: false,
            boundaryConsumed: false,
            appended: false,
          };
          inner.send(input);
        },
        ...(inner.append
          ? {
              async append(input: TurnInput) {
                const active = state && state.turnId === input.turnId ? state : undefined;
                if (active) {
                  active.pendingAppend = true;
                  active.boundaryConsumed = false;
                }
                try {
                  await inner.append!(input);
                } finally {
                  if (active) active.pendingAppend = false;
                }
                if (active && state === active) {
                  active.appended = true;
                  if (!active.boundaryConsumed) consumeBoundary(active);
                }
              },
            }
          : {}),
        interrupt: () => inner.interrupt(),
        answer: (askId, optionId) => inner.answer(askId, optionId),
        stop: (opts) => inner.stop(opts),
      };
    },
  };
}
