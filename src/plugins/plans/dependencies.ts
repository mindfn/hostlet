import type { Plan } from './index.ts';
import { planMentions, planRefs, withPrerequisites } from './console/view.mjs';

export { planMentions, planRefs, withPrerequisites };

/** Follow direct prerequisites until the edited plan would be reached again. */
export function prerequisitePath(plans: ReadonlyMap<string, Plan>, from: string, to: string): string[] | undefined {
  const previous = new Map<string, string | undefined>([[from, undefined]]);
  const queue = [from];
  for (const id of queue) {
    if (id === to) {
      const path: string[] = [];
      for (let step: string | undefined = id; step !== undefined; step = previous.get(step)) path.push(step);
      return path.reverse();
    }
    for (const needed of planRefs(plans.get(id)?.dependencies ?? '')) {
      if (previous.has(needed)) continue;
      previous.set(needed, id);
      queue.push(needed);
    }
  }
}
