---
name: works-ops
description: 在 Hostlet 管理主题产物与素材、查看共享条目，写入主题文件、登记外部原件或向查看器投递定位与批注动作时使用。
---

# 产物与查看器操作

通过 `host_api_info` 查参数，`host_invoke` 调用：

- 正式交付、RFC 和长期学习资料放主题 `artifacts/`，可直接写入或调 `works.write`。聊天截图与附件放 `attachments/`，一次性验收截图、临时补丁及隔离 worktree 放 `tmp/`。改项目代码直接在引用目录里改，引用仓库里的 git 提交会自动认领。
- 用 `works.add` 登记正式文字结论、参考链接或外部原件。结论归入产物，链接、外部原件和自动认领的提交归入素材。用 `works.pin` 可将条目置顶为产物，取消后恢复原分类。
- 用 `works.list` 查看产物与素材。`scope: "own"` 列本主题的条目，`scope: "shared"` 列祖先和直接引用主题的只读条目。默认 `all` 同时列出两者。共享条目沿用来源分类与原件地址。
- **查看器交互与批注**：`works.log` 按资源、事件或批注编号查看工作台记录；`works.observe` 记下查看、定位等观测事件（只进工作台流水，不产生批注）；`works.act` 在控制台查看器中打开或定位到指定资源与位置。要写批注用 `annotations.create`，读取用 `annotations.list`。
- 用 `files.retain` 的 `resource` 和 `on` 保留或取消保留文件和目录，目录内的文件一并受到保护。也可以在文件树的 ⋯、产物行或「存储空间」单主题详情页选择「保留」。`works.pin` 置顶本主题产物时也保护原件。存储清理只扫描 `tmp/`、`attachments/` 和主题根目录里没人认领的文件/目录（`tmp/` 下无保护后代的目录按整目录清理），从不扫描或自动清理 `artifacts/`。
