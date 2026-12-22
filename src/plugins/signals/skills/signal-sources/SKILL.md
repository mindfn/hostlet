---
name: signal-sources
description: 在 Hostlet 里查看、添加、移除 RSS 或 Atom 信号源，按全局与主题分组管理订阅。
---

# 信号源管理

「信号」主题（默认在「系统」下）集中保存订阅和讯息。「信号源」页统一编辑定时刷新与全局默认成员。直接在分组头修改主题整理成员，清空时沿用全局默认；用来源行的「修改归属主题」移动来源，已有讯息会随来源转组。

先用 `topic_tree` 找相关主题。需要核对关注点时读 `topic_about`。

- 通用来源默认归「信号」主题的全局分组。
- 已有主题在跟踪同类资讯时，关联那个主题。人在「信号源」页添加时可以直接选主题；成员用 `post_to_topic` 把地址、名称和关注点交到目标主题，在那里添加。
- 用户要长期跟踪一个新方向时，可在合适的父主题下用 `topic_create` 开主题，在摘要写清关注点。若多个归属都合理且会改变后续整理，用 `ask_choice` 给出选项和理由。

在来源关联的主题通过 `host_invoke` 管理。全局来源在「信号」主题操作。

| 操作 | 参数和用途 |
| --- | --- |
| `signals.book` | 查看当前分组的来源和条目 |
| `signals.source_add` | `url` 为 RSS 或 Atom 地址，`name` 可选。添加时读取一次 |
| `signals.source_remove` | `source` 为来源编号。停止跟踪，保留已收到的条目 |
| `signals.refresh` | 立即查看当前分组的来源 |
| `signals.mark` / `signals.dismiss` | 用 `item` 指定条目，标记值得看的或划掉不相关的 |
| `signals.discuss` | 用 `item` 为单条开讨论主题；仅在机主明确要求展开讨论时调用，自动整理信号时不默认开主题 |
| `signals.read` | 用 `item` 按需获得已保存 Markdown 的主题与路径。摘要任务按通知携带 `request` |
| `signals.archive` | 用 `item` 把发布方的正式 PDF 原样存进「信号」，返回规范资源地址。仅在机主要打开或精读原件时调用，已归档的直接返回原有地址 |

添加后告知关联主题或全局分组、来源和首轮读取结果。后续信号的收件箱提醒指向分组主题，并按该主题的整理成员或全局默认成员唤醒可用成员。自动整理新信号时只做 `signals.mark` / `signals.dismiss` 并向机主汇报推荐清单，不要默认批量调 `signals.discuss` 开子主题。

## 引用原件

`signals.read` 给的是抽取的 Markdown，抓取失败时只有订阅摘录，不能当作原件引用。原件只在「信号」存一份，由 `signals.archive` 取得。解读、图解、互动页面和视频放业务主题的 `artifacts/`，用返回的 `res:topic/…/signals/originals/….pdf` 链接指向原件，不要把 PDF 复制进主题。

业务主题用 `topics.ref_add` 引用「信号」主题后，链接在当前主题只读打开；没有引用时会切到「信号」打开。没有正式 PDF 或下载失败时操作会说明原因，改为链接发布页，并写明原件未归档。
