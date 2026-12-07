# Changelog

## 2.0.0-beta.4 — Sentence timestamp compatibility

- 句级ASR结果有有效segments时，忽略未返回或为null的words；同样支持words有效而segments为null。
- 仍拒绝只有全文、两种时间戳都缺失或实际时间戳结构无效的响应，不伪造字幕时间。
- 补充可选null字段、静音空数组和异常时间戳的离线回归。

## 2.0.0-beta.3 — First public beta

- 从本地TypeScript测试版整理为可独立构建、测试和安装的公开项目。
- 提供单一用户脚本及GitHub安装/更新元数据。
- 包含ASR/翻译独立工作池、连续原文/中文进度、多服务档案和逐站/全网站许可。
- 包含移动端设置抽屉、字幕显示调整、耗时卡片和脱敏诊断。
- 增加MIT许可、隐私、安全、贡献与已知问题说明以及离线CI。

这是公开整理版本，不代表此前审查的业务边界已经全部修复。当前兼容范围和限制见docs/KNOWN_ISSUES.md。
