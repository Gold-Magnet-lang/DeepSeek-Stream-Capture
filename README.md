# DeepSeek 流式捕获 · Markdown 导出

[![License](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Version](https://img.shields.io/badge/version-1.0.0-orange.svg)](Version)

**一个运行在 `chat.deepseek.com` 的浏览器用户脚本。它在页面正常接收回答的同时，旁路读取 `completion`（新对话）和 `edit_message`（修改消息）的响应流，把思考过程、回答正文和网页提示整理成可读的 Markdown 文件。**

当网页端把已经生成的内容替换为“**这个问题我暂时无法回答**”之类的模板时，脚本会优先导出替换前的原文，并在 Markdown 顶部注明过滤状态。

![捕获面板预览](./browser-preview.png "捕获面板预览")

> [!NOTE]
> 它不是服务端“越狱”。脚本只能保留服务器曾经下发到浏览器的内容；如果服务器从一开始就没有发送正文，脚本无法凭空恢复。

## 文件

| 文件 | 用途 |
| --- | --- |
| [deepseek-stream-capture.user.js](./deepseek-stream-capture.user.js) | 主脚本，安装或粘贴这一份即可 |
| [example-output.md](./example-output.md) | 用脚本生成逻辑产出的合成示例，展示最终排版 |
| [verify-capture.mjs](./verify-capture.mjs) | 开发用 Node 回归测试，可选 |
| [browser-harness.html](./browser-harness.html) / [verify-browser.mjs](./verify-browser.mjs) | 开发用浏览器冒烟测试，可选 |

## 🚀 安装

### ✅方式 A：用户脚本管理器（推荐）

推荐 Tampermonkey 或 Violentmonkey，Chrome 和 Edge 均可。

1. 在浏览器扩展商店安装 Tampermonkey（或 Violentmonkey）。
2. 打开扩展的脚本管理页，选择“添加新脚本”。
3. 删除默认模板，粘贴 [deepseek-stream-capture.user.js](./deepseek-stream-capture.user.js) 的全部内容，保存。
4. 打开或刷新 `https://chat.deepseek.com/`。右下角出现“DS 捕获”悬浮按钮，即表示脚本已启动。
5. 如果页面已经打开，需要刷新一次再开始提问，确保脚本在页面加载最早阶段挂上监听。

脚本使用 `@run-at document-start`，因此能捕获刷新后的第一轮回答。

### 方式 B：DevTools 代码段（不安装扩展）

如果不想安装扩展，可以把脚本当作 DevTools Snippet 运行。它与方式 A 二选一；同时保留用户脚本会导致重复运行，但脚本自身也有防重复标记。

1. 打开 `https://chat.deepseek.com/`，按 F12 打开开发者工具。
2. 进入“源代码 / Sources” → “代码段 / Snippets”，新建一个代码段。
3. 粘贴主脚本全文，按 `Ctrl+Enter`（或点击运行）。
4. 之后正常提问，脚本会捕获运行之后产生的响应。
5. 刷新页面后代码段不会自动运行，需要重新执行一次；也不能补抓运行之前的回答。

## 📖使用

1. 正常打开 DeepSeek 对话页。如果需要“思考过程”，请开启页面的“深度思考”模式；未开启时响应流里可能根本没有思考片段，导出的文件自然也不会有“思考过程”章节。
2. 正常提问，或编辑已发送的消息。新对话对应 `completion`，修改消息对应 `edit_message`。
3. 回答完成（包括被替换为模板）后，右下角“DS 捕获”按钮上会出现记录数量。点击展开面板。
4. 每条记录会显示类型、时间、标题、字数，以及状态标签：
   - **已完成 / 未完成**：普通完成，或流提前中断；
   - **过滤前原文**：检测到内容过滤，且成功保留了替换前的回答；
   - **已过滤**：检测到过滤，但流里没有过滤前的回答正文。
5. 点击记录上的“导出 .md”下载单条记录；点击“导出全部 .md”把当前保留的所有记录合并成一个文件。
6. 可选勾选“完成后自动下载”，让每条回答结束时自动下载单独的 Markdown。默认关闭。浏览器可能会要求你允许 `chat.deepseek.com` 的自动下载权限，否则地址栏可能提示已拦截自动下载。
7. 点击“清空”会删除脚本保存在本机的全部捕获记录，**不可恢复**。

## 📝 输出格式

单条记录的结构如下：

> # DeepSeek 对话记录
>
> - **捕获时间**：……
> - **页面标题**：……
> - **接口**：新对话（`completion`）
> - **消息 ID**：request … → > response …
> - **网页最终状态**：内容过滤> （`CONTENT_FILTER`）
> - **网页最终显示**：网页最终替换成的> 模板文字
>
> > **网页端已触发内容过滤。** 下面的“**回答**”是过滤前从响应流中捕获的原文……
>
> ---
>
> ## 思考过程
>
> ……
>
> ## 回答（过滤前原文）
>
> ……
>
> ## 网页提示
>
> ……

- 章节标题会根据实际捕获情况变化：没有思考片段时不会出现“思考过程”；没有 `TIP` 片段时不会出现“网页提示”。
- 触发过滤且成功恢复时，回答标题为“回答（过滤前原文）”；命中过滤但流中没有回答正文时，标题为“回答（网页最终显示）”，并在正文前给出提示。
- 回答正文按原样插入，保留模型输出的 Markdown 标题、列表、代码块、表格等，不转义、不压成纯文本。
- 没有触发过滤时，状态显示为“已完成”，且不会出现过滤警告。
- **完整示例见 [example-output.md](./example-output.md)**（合成内容，仅展示版式）。

## 过滤恢复的原理

1. 脚本在页面加载早期包装 `fetch`，并监听 `XMLHttpRequest` 的 `progress` 事件。它只关注 `chat.deepseek.com` 上的 `/chat/completion` 和 `/chat/edit_message`。
2. 对于 `fetch`，脚本读取原始 `Response` 的 `clone()`；对于 XHR，脚本读取 `responseText` 的副本。页面自己拿到的响应不受影响，界面照常展示。
3. DeepSeek 用 SSE 下发 JSON 补丁。脚本按事件流解析，把路径补丁、追加操作、批量补丁和根级补丁还原成 `response.fragments`。片段类型包括 `THINK`（思考）、`RESPONSE`（回答）、`TEMPLATE_RESPONSE`（模板）和 `TIP`（提示）。
4. 当新的 `fragments` 数组覆盖旧数组时，脚本在内存里保存一份“替换前的富片段快照”。如果最终响应变成 `CONTENT_FILTER`，且最终片段里已经没有回答正文，就用快照里的思考、回答和提示生成记录；如果最终片段里仍有回答正文，则按过滤前原文处理。
5. 实际上，过滤结束时服务端会在根级补丁里直接给出 `status`、`quasi_status`、`fragments` 等字段。脚本把这些字段归并到 `response` 下，确保最终模板不会覆盖快照。

因此，脚本能恢复的是“先流出了正文，之后又被替换”的情况。如果模板是第一条片段，或者服务器直接拒绝生成，便没有可恢复的原文。

## 资源占用

- 没有常驻轮询、定时器或 `MutationObserver`；工作由网络响应和点击事件触发。
- 只旁路读取指定接口的响应流。SSE 解析后立即丢弃原始帧，不保存整段网络日志。
- 每次捕获先得到一个记录对象，完成后加入内存列表；**列表最多 20 条，并受约 700,000 字符的存储预算限制，超出时自动丢弃最旧的记录**。
- 记录保存在 `chat.deepseek.com` 的 `localStorage`，键名为 `ds_stream_capture_v1`。如果写入失败（配额不足、隐私模式等），会继续删除旧记录重试；仍失败时脚本继续在内存中工作。
- 导出时才拼接 Markdown；自动下载默认关闭。下载用的临时 Blob URL 会在 10 秒后回收。
- UI 放在 Shadow DOM 中，样式内嵌，不加载外部字体、图片或脚本；面板默认收起。
- 脚本不发起额外的网络请求。

## 隐私与使用边界

- 捕获内容可能包含网页端原本已经撤下的文字。它只保存在本机浏览器中；导出的 `.md` 文件由你自行保管。
- 在共用电脑上，记得用面板的“清空”删除记录；卸载脚本后，还需要清除 `chat.deepseek.com` 的站点数据，才能彻底移除 `localStorage` 里的内容。
- 请只保存你有权保存的对话内容，并遵守平台条款和当地法律。脚本不修改服务器响应，也不改变网页实际显示的内容。
- DeepSeek 可能调整接口路径、补丁格式或传输方式。当前脚本针对 `completion` / `edit_message` 的 SSE 补丁流编写；若接口变动，需要更新脚本。

## 兼容性与验证

- 已在 Chrome 中以无头模式跑通真实浏览器冒烟测试，覆盖 fetch 钩子、合成 SSE、过滤恢复、Markdown 输出、面板打开、记录计数和页面响应体不被修改。
- 使用三份实际响应抓包验证了解析与过滤恢复；测试脚本在抓包文件缺失时会跳过对应用例。
- 主要面向 Chrome / Edge。Firefox 与其他浏览器未做实测；需要浏览器支持 `Response.clone()`、`TextDecoder`、`ReadableStream`、Shadow DOM 等现代 API。
- Node 回归测试：

  ```powershell
  node verify-capture.mjs
  ```

- 浏览器冒烟测试：

  ```powershell
  node verify-browser.mjs
  ```

  默认查找 `C:\Program Files\Google\Chrome\Application\chrome.exe`；不在默认位置时，可用 `CHROME_PATH` 环境变量指定。

## 📄 许可证

本项目基于 [MIT](LICENSE) 许可证开源。
