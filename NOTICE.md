# 来源、致谢与 AI 生成说明

## 借鉴的原项目

- 项目：**PaperDownloader**
- 仓库：<https://github.com/jklincn/PaperDownloader>
- 作者与版权：jklincn，Copyright (c) 2023 jklincn
- 许可证：MIT
- 原始形态：使用 Python + Selenium 批量下载知网 / 万方文献的脚本
- 主要脚本：[main.py](https://github.com/jklincn/PaperDownloader/blob/main/main.py)、[core.py](https://github.com/jklincn/PaperDownloader/blob/main/core.py)、[driver_helper.py](https://github.com/jklincn/PaperDownloader/blob/main/driver_helper.py)

本扩展借鉴了原项目的**使用场景与工作思路**：在知网检索结果中勾选文献，批量获取 PDF / CAJ，并按标题整理文件名。本扩展的界面、后台下载编排、存储、测试和文档是针对浏览器环境独立编写的 Manifest V3 扩展；它不依赖原 Python 脚本运行，也不是上游官方版本，与原作者没有隶属、合作或背书关系。

原项目的名称、代码和文档归其作者所有。为尊重原项目并保留其许可声明，[LICENSE](LICENSE) 保留了 `Copyright (c) 2023 jklincn`，并加入了本项目版权持有人尤烁的版权声明。这不表示原作者参与、认可或背书本扩展。

感谢 jklincn 将 PaperDownloader 以 MIT 许可证开源，也感谢所有相关开源工具的作者。

## AI 生成说明

本扩展的源代码、测试、界面截图和文档由 AI 编程助手 **DeepSeek Harness** 根据用户的具体需求生成并反复修改。用户提出需求，参与体验反馈、验收和发布决策；AI 负责实现与整理。

AI 生成的软件可能包含错误、遗漏、不准确的说明或对浏览器 / 知网页面行为的错误假设。发布者与使用者应自行审阅代码、核对许可与平台规则，并在自己的账号、浏览器与网络环境中先用少量文献验证。对本扩展的适用性、准确性或不侵权不作保证。

## 使用边界与免责声明

- 本扩展不是知网（CNKI）的官方产品，也未获得知网的认可或授权；相关名称、商标和平台内容归其权利人所有。
- 本扩展只辅助用户整理和下载其**有权访问**的文献。它不会绕过登录、验证码、安全验证、付费墙、机构订阅范围或下载权限。
- 请遵守所在机构的订阅协议、知网使用条款、著作权规定和适用的法律法规；不要使用过高并发或过短间隔给网站带来不合理负担。
- 自动化测试使用本地模拟的网页与真实 Edge 浏览器，**没有登录真实知网账号，也没有对真实知网下载进行自动化验证**。知网页面改版、机构入口差异和访问频率限制都可能影响实际使用。
- 软件按 MIT 许可证“按现状”提供，不附带任何明示或默示的担保。使用本扩展产生的下载、账号或合规风险由使用者自行承担。完整许可文本见 [LICENSE](LICENSE)。

## 第三方

本扩展不打包第三方 JavaScript 运行库，也没有自建后端。Chrome / Edge 的扩展 API 由浏览器提供；图标与界面由本项目的 AI 生成 / 编写。
