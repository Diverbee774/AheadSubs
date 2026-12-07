# 第三方说明

AheadSubs 自身代码按MIT许可证发布。仓库不分发Whisper/Qwen/NLLB等模型权重，不分发Speaches、Ollama、DeepLX容器，也不把第三方播放器或测试视频打包进安装脚本。外部模型/服务需用户自行取得并遵守相应许可与条款。

当前运行时bundle仅导入仓内模块；开发依赖通过npm安装，不把node_modules提交到仓库：

| 开发依赖 | 用途 | 上游许可 |
|---|---|---|
| TypeScript | 严格类型检查 | Apache-2.0 |
| esbuild | 单脚本打包 | MIT |
| @types/node | Node API类型 | MIT |

具体依赖版本、间接依赖及完整许可文本以package-lock.json及各npm包LICENSE为准。类型声明/构建工具的许可不会覆盖外部模型和供应商条款。

项目架构受到常见MSE捕获和OpenAI兼容接口实践启发；本仓并非OpenAI、Meta、DeepSeek、Groq、Tampermonkey或相关模型/服务的官方项目，与其无隶属关系。品牌名称仅用于兼容性说明。

后续若引入第三方运行时代码、字体、图片、播放器库或测试媒体，必须审查其许可并在此补充，不应依赖打包器自动保留全部来源信息。
