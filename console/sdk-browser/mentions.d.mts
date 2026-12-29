export function mentionLineStart(line: string): number;
export interface MentionCandidate {
  memberId: string;
  handle: string;
  aliases?: readonly string[];
}
export interface MentionParse {
  targets: string[];
  rest: string;
}
export function leadingMentionEnd(text: string, candidates: readonly MentionCandidate[]): number;
export function parseLeadingMentions(text: string, candidates: readonly MentionCandidate[], expandAll?: boolean, onUnknown?: (name: string) => void): MentionParse;
export const mentions: {
  /** Parse against the caller's eligible candidates. @all expands to those candidates. */
  parse(text: string, candidates: readonly MentionCandidate[]): MentionParse;
};
