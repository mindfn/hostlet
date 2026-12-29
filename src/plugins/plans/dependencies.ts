import { elsewhere } from 'hostlet/sdk';
import type { Plan } from './index.ts';
import { planMentions, planAddress, planRefs as plansIn, withPrerequisites as withPlans } from './console/view.mjs';

export { planMentions };
export { planAddress as namedPlan };

/** A plan waits for those of this host. One of another that its text names is only named, and stays in the text. */
export const planRefs = (text: string) => plansIn(text).filter((id) => !elsewhere(id));
export const withPrerequisites = (text: string, ids: readonly string[]) => withPlans(text, [...plansIn(text).filter(elsewhere), ...ids]);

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
