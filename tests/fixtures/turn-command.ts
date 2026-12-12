// These clients receive one command per prompt. The last line can be the unread footer.
export function turnCommand(text: string): string {
  const batch = text.split(/\n---\n/).at(-1)!;
  const directed = batch.split(/\n\n(?:\[(?:旁观背景|Background)|未展开 |还有 \d+ 条 @|No unread messages omitted|Omitted \d+ unread)/)[0]!;
  return directed.trim().split(/\r?\n/).at(-1) ?? '';
}
