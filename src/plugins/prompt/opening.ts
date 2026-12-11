import { blockText } from 'hostlet/sdk';
import type { ContextBlock } from 'hostlet/sdk';

export type Section = ContextBlock['section'];
/** A block as it is sent: its last `cut` lines left out, and optional shortened lines when a single kept line overflows. */
export interface Placed { block: ContextBlock; cut: number; lines?: string[] }

const ORDER: Section[] = ['pickup', 'topic', 'resume'];
/** Minimum characters kept on a single `keep` line when shortened, so IDs and topic locators stay readable. */
const MIN_KEEP_LINE = 120;

const rendered = (item: Placed) => blockText(item.lines ? { ...item.block, lines: item.lines } : item.block, item.cut);

/** ② pickup, ③ topic, ④ resume, each under its heading, blocks in the order they came. */
export function openingText(placed: Placed[], heads: Record<Section, string>): string {
  return ORDER.flatMap((section) => {
    const own = placed.filter((item) => item.block.section === section);
    return own.length ? [[heads[section], ...own.map(rendered)].filter(Boolean).join('\n')] : [];
  }).join('\n\n');
}

/**
 * Fit an opening into `budget` characters of rendered text:
 * 1. Drop trailing lines from non-`keep` blocks in reverse order (④ → ③ → ②), leaving an omission hint.
 * 2. If still over budget, drop trailing lines from multi-line `keep` blocks (④ → ③ → ②), keeping at least one line.
 * 3. If a titled `keep` line still overflows the budget, switch to its explicit `compact` locatable form (if provided)
 *    and only then shorten its tail with `…` down to `MIN_KEEP_LINE` characters.
 * Budgets smaller than the section headings, omission hints, and minimum locatable floor render that floor instead of blank output.
 */
export function fitOpening(blocks: ContextBlock[], heads: Record<Section, string>, budget: number): Placed[] {
  const placed: Placed[] = blocks.map((block) => ({ block, cut: 0 }));
  const excess = () => [...openingText(placed, heads)].length - budget;
  for (const section of [...ORDER].reverse()) {
    for (const item of placed.filter((one) => one.block.section === section && !one.block.keep).reverse()) {
      while (item.cut < item.block.lines.length && excess() > 0) item.cut++;
    }
  }
  for (const section of [...ORDER].reverse()) {
    for (const item of placed.filter((one) => one.block.section === section && one.block.keep).reverse()) {
      while (item.cut < item.block.lines.length - 1 && excess() > 0) item.cut++;
    }
  }
  for (const section of [...ORDER].reverse()) {
    for (const item of placed.filter((one) => one.block.section === section && one.block.keep && one.block.title).reverse()) {
      const kept = item.block.lines.length - item.cut;
      for (let i = kept - 1; i >= 0; i--) {
        if (excess() <= 0) break;
        const lines = item.lines ?? item.block.lines;
        const compact = item.block.compact?.[i];
        if (compact !== undefined && [...compact].length < [...lines[i]!].length) {
          const copy = [...lines];
          copy[i] = compact;
          item.lines = copy;
        }
        const over = excess();
        if (over <= 0) break;
        const current = (item.lines ?? item.block.lines)[i]!;
        const chars = [...current];
        if (chars.length <= MIN_KEEP_LINE) continue;
        const nextLen = Math.max(MIN_KEEP_LINE - 1, chars.length - over - 1);
        const copy = [...(item.lines ?? item.block.lines)];
        copy[i] = `${chars.slice(0, nextLen).join('')}…`;
        item.lines = copy;
      }
    }
  }
  return placed;
}
