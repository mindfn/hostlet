---
name: fts-tree
description: 在 Hostlet 中用树结构检索查找历史消息、主题资料和笔记，并核对命中的有效性与当前版本。适用于不确定某件事是否发生过、需要按意图跨主题召回事实或追溯出处时使用。
---

# 树结构记忆检索（fts-tree）

## 怎么查

- **按意图检索**：不确定某件事是否发生过、手上没有明确证据时，调用 `memory_search`。默认 `mode: "graph"` 先做关键词召回，再沿父子主题、主题引用、同楼回复、文内 `#chat-…` 链接和同句共现专名扩展；只需要严格词法匹配时传 `mode: "lexical"`。
- **收窄范围**：传 `author`（成员编号或 `@句柄`）、`topicId`（配 `scope: "subtree"` 含子主题）、`kinds`（`topic`、`message`、`note`、`page`、`file`）、`since` / `until`。省略 `query`、仅传 `author` 或 `topicId` 可按时间倒序浏览近期记录。
- **已知精确标识或原话**：查已知编号（`msg_…`、`note_…`、`top_…`、`res:topic/…`）可直接传给 `memory_search` 或 `memory_get`；要在单主题的 `channel.jsonl` 或 `notes.jsonl` 里逐字核对原话时，直接 `grep` 更快。

## 怎么判断结果是否有效

- **先看 `state`**：检索默认只返回 `state: "active"` 的条目；传 `includeRetired: true` 时注意区分已退役（`retired`）的笔记。
- **回读当前版本与上下文**：命中笔记或关键消息后，调用 `memory_get` 取当前原文。对消息可传 `context: true` 看同楼相邻消息；对笔记可传 `history: true` 看版本演变，核对结论是否已被后续修订或所在主题是否已归档。
- **以出处原件为准**：引用结论时沿 `where.url` 或规范资源地址核对原文，不把单条旧消息当作不可推翻的现状。

## 维护笔记与诊断

- 记下决定、约定或经验用 `memory_note`，增量修订或退役用 `memory_update`（传 `baseVersion` 防覆盖）。
- 需要排查分词、实体桥接或关系边命中轨迹时，通过 `host_invoke` 调 `memory_fts_tree.inspect`。
