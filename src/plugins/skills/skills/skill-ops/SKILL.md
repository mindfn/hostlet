---
name: skill-ops
description: 在 Hostlet 安装 Skill、处理同名来源、查看或停用主题可用的 Skill 时使用。
---

# 管理 Skill

用 `host_api_info` 查看操作参数，再用 `host_invoke` 调用。

## 安装

先问用户要装到全局（`scope: "global"`），还是当前主题及子主题（`scope: "topic"`）。对话里代装时明确传范围。控制台的「安装 Skill」装到全局。

用 `skills.install` 安装上传文件、链接或本地目录。可先用 `skills.list` 查看同名来源。安装操作会列出目标位置已有的同名 Skill，以及会被盖过的上游同名 Skill。把具体来源告诉用户，等确认覆盖后再带 `replace: true` 调用。提请审批时带 `why` 说明原因。

## 同名覆盖与来源冲突

「内置」指插件自带的 Skill。「自定义」指全局目录或主题目录里的 Skill。默认从当前主题、各级上级主题、全局目录到插件依次查找同名项，最近的来源生效。

在当前主题调用 `skills.list`，用 `origin`、`layer`、`source` 说明生效来源，用 `shadowed` 列出被盖住的更远来源。用 `skills.conflicts` 核对冲突和已选的来源。

用户可在收件箱或对话的来源卡选「保留本地」或「改用上游」。代办时，先确认用户选哪一项，再用 `skills.conflict` 提交 `skills.conflicts` 返回的 `place` 和 `name`，以及 `choice: "keep-local"` 或 `choice: "use-upstream"`。保留本地时传这一版的 `upstreamVersion`，清除决定时传 `choice: null`。客户端发现目录的同名 Skill 卡片只提供「保留本地」；要改用上游，先由用户决定如何移走客户端自己的副本。

## 停用

用户说 Skill 太多时，先用 `topics.caps` 列出 `id` 以 `skill:` 开头且 `on` 为真的条目。标出本主题设置的（`own !== null`）和继承的（`own === null`），再问要停用哪些、范围是全局还是当前主题及子主题。

- 全局用 `skills.switch`，传 Skill 名称和 `action: "disable"`，带 `why` 提请审批。它修改全局默认开关。
- 当前主题及子主题用 `topics.cap_set`，传能力编号 `skill:<名称>` 和 `on: false`。要收回本主题设置并恢复继承时，传 `on: null`。
