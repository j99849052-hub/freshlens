# 时效镜 FreshLens

FreshLens 给网页里的日期、版本、数值等信息划线。点开后可以看核验理由、来源原文和适用条件，方便判断旧帖子里的信息还能不能用。

![时效镜 FreshLens 封面](assets/cover.png)

知乎黑客松 S3 · AI × 知识与探索。产品介绍和换帖实测见[产品说明计划书](docs/project.md)。

## 运行 Demo

1. 在仓库 Releases 下载 `FreshLens-0.8.18-demo.zip`，解压整个压缩包，准备 Node.js 24 或更新版本。
2. 在 Windows 双击 `Start-Demo.cmd`。也可在工程目录执行 `npm start`。提交包已包含构建产物，直接运行 Demo 无需安装 npm 依赖。
3. 打开 [浏览器演示页](http://127.0.0.1:8787/demo)。页面会实时核验三条公开示例。点击划线，可查看来源和数值。网络用于读取公开来源。
4. 演示结束后，在服务窗口按 Ctrl+C。若端口已被占用，请使用已启动的 FreshLens 服务，或先关掉你此前启动的同端口服务。

## 验收 Chrome 或 Edge 扩展

1. 保持服务运行。在 Chrome 打开 `chrome://extensions`，或在 Edge 打开 `edge://extensions`。开启开发人员模式，加载本包的 `extension` 文件夹。
2. 若安装了多个 FreshLens，只启用当前版 0.8.18。打开 [扩展验收页](http://127.0.0.1:8787/demo/extension)，等划线出现，点开第二句。顶部应优先显示国家统计局公报，其他来源中可打开工信部报告。刷新后重复检查。
3. 可打开自己选的知乎回答或专栏，检查自动划线和来源。0.8.18 的统计识别案例位于服饰报道中，查找「8628亿元」可定位原句。[知乎示例文章](https://zhuanlan.zhihu.com/p/2083497875653371358)
4. 在正文里拖选一句未划线的文字，再点右下角「核验选中文字」。有对题的摘要时会附上链接。摘要线索仍需打开来源核对。
5. 正文同段标出的来源或官方说明链接，会优先读取并按同一证据规则核对。同句识别到多项指标时，可在核验面板切换查看。
6. 在网页正文按 `Alt+Shift+F` 暂停当前标签页的标注，再按一次恢复。
7. 近期新闻找不到参考来源时，会补查已接入的媒体公开栏目。可在浮窗中核对报道日期和正文摘录。栏目暂未更新时，约五分钟后可重新检查。

## 从源码构建

在工程目录运行 `npm ci`、`npm run typecheck`、`npm test`、`npm run build`。默认通过公开检索和官方数据来源完成演示，可通过 `npm run connect:zhihu` 配置知乎开放平台检索。有可用 DeepSeek 凭证时，也可通过 `npm run connect:deepseek` 启用语义核验。凭证使用本地设置，本包不含密钥。

需要增加公众号来源时，可在后端配置 `SOCIALDATAX_API_KEY` 或用户目录下的 `.freshlens/socialdatax.key`。这是按调用计费的可选服务。重启后可在 `/health` 查看 `search:socialdatax` 和 `page-text:socialdatax`。
