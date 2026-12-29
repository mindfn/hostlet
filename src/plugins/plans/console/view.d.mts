export function planAddress(id: string): string;
export function planRefs(text: string): string[];
export function planMentions(text: string): string[];
export function withPrerequisites(text: string, ids: readonly string[]): string;
