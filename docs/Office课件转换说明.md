# Office 课件转换说明

> 更新：2026-11-29
> 适用版本：v0.8.8 之后

## 一、这个功能解决什么

导入 `.pptx` / `.docx` 课件时，应用要把 Office 文档"重新排一遍版"才能显示。这一步由本机渲染器完成，**数学公式、特殊符号、绝对定位文本框容易错位**——公式里的 `∫`、`sec`、括号和下标的显示常常与 PowerPoint 里不一致。

转换功能把课件交给**本机安装的 Word / PowerPoint** 导出成 PDF，再用 PDF 渲染，所见即所得。

## 二、使用方式

### 电脑浏览器

1. 打开 `http://127.0.0.1:8787`
2. 导入 `.pptx` / `.docx`
3. 弹出对话框：
   - **转为 PDF 导入**：调用 Word/PowerPoint 转换（约 10 秒），排版准确
   - **直接打开**：用内置渲染器打开，速度快，但公式/符号可能有偏差

### 平板（APK）

平板应用没有 Word/PowerPoint，**无法转换**。导入 Office 文件时会提示：

> 平板应用里无法转换为 PDF（转换需要电脑上的 Word 或 PowerPoint）。直接打开时公式和特殊符号可能有偏差。

平板上要看准确排版，可以：

1. 平板浏览器访问电脑服务（热点/局域网）→ 在浏览器里导入并转换
2. 或先在电脑上转换、保存，平板上从书架打开已转好的 PDF

## 三、前置条件

| 项 | 要求 |
|---|---|
| 操作系统 | Windows（使用 COM 自动化） |
| 安装的软件 | Microsoft Word（.docx）或 PowerPoint（.pptx） |
| 运行位置 | 电脑端的本机服务（`server/local.mjs`） |
| 文件大小 | 单文件 ≤ 120 MB |

## 四、实现说明

```
浏览器 POST /api/convert?ext=pptx（文件二进制）
        ↓ 立即返回 { id }（异步任务）
服务器：PowerShell COM 打开文档 → 导出 PDF → 暂存
        ↓
浏览器每 1.5 秒 GET /api/convert/<id>
        ↓ 完成时返回 PDF
前端用 pdf.js 打开 PDF
```

关键文件：

| 文件 | 作用 |
|---|---|
| `server/convert.ps1` | Word/PowerPoint COM 转换脚本 |
| `server/convert.mjs` | 调用 PowerShell、管理临时文件、任务队列 |
| `server/api.mjs` | `/api/convert` 路由（POST 建任务、GET 查询） |
| `src/api.js` | 前端 `convertOfficeFile()`：上传 + 轮询 |
| `src/main.js` | 导入流程与转换确认弹窗 |

## 五、踩过的坑（维护参考）

| 现象 | 原因 | 处理 |
|---|---|---|
| 上传后一直无响应 | `Readable.toWeb + duplex:'half'` 读不到浏览器大 POST | 改原生 `request.on('data'/'end')` |
| 请求 12 秒后 ERR_CONNECTION_RESET | Chrome/Edge 大 POST 的 `Expect: 100-continue` 未被响应 | 服务器加 `checkContinue` |
| 转换完成后连接被重置 | 单个请求挂起 10+ 秒 | 改异步任务 + 轮询 |
| 点了"是"却直接打开 | 浏览器静默拦截 `window.confirm` | 改应用内 `<dialog>` |
| 轮询一直 403 | 同源 GET 不发送 `Origin` | 加 `Sec-Fetch-Site` / `Referer` 判断 |
| 转换被跳过 | 访问口令未填写 | 口令持久化 + 转换前检查提示 |
| PDF 公式符号错乱 | pdf.js 对 PowerPoint 数学字体映射失败 | ① 补标准字体/CMap ② 可选图片版 PDF |
| 图片 PDF 页面崩溃 | 1400px 图片 × 49 页体积过大 | 降到 900px JPEG（2.4MB） |

## 六、已知限制

1. **转换依赖 Office**：没有安装 Word/PowerPoint 的机器无法转换，会提示失败并回退原格式。
2. **平板不可用**：Android/Harmony 应用里没有 COM，转换按钮被隐藏并给出说明。
3. **文字 PDF 仍有字体偏差**：pdf.js 对部分 PowerPoint 数学字体支持不足，个别符号可能仍不完美；对排版要求极高时可用图片版（`server/convert.ps1` 的 `ImageDir` 分支）。
4. **转换是同步阻塞单实例**：同时只处理一个转换，多个文件会排队。
