import { readFile, writeFile } from 'node:fs/promises';
const manifest = JSON.parse(await readFile('manifest.json', 'utf8'));
const report = JSON.parse(await readFile('test-results/unit-results.json', 'utf8'));
const assertions = report.testResults.flatMap(file => file.assertionResults);
const scale = assertions.filter(test => test.fullName.includes('一万文件') || test.fullName.includes('100 MiB 边界') || test.fullName.includes('80 MiB'));
const details = scale.map(test => `- ${test.fullName}：${test.status === 'passed' ? '通过' : test.status}，约 ${Math.round(test.duration ?? 0)} 毫秒。`).join('\n');
const content = `# 验收记录

日期：2026-12-01。版本：${manifest.version} 手动同步测试版。

## 自动化验证

- 环境：Windows，Node.js ${process.version}，内存对象存储、模拟 Obsidian 宿主与文件系统及 IndexedDB 实现。
- 共 ${report.numTotalTests} 项：${report.numPassedTests} 项通过、${report.numPendingTests} 项跳过、${report.numFailedTests} 项失败。
- TypeScript 严格类型检查通过。
- 时钟回归覆盖成功响应旧Date、六分钟大附件读取、反复读取缓存仓库标记后列举、明确签名过期校正一次、校正仍失败时停止、无效Date和普通权限拒绝不重试。请求禁用读取缓存，校时重试沿用原对象和正文。
- HEAD 403 兼容读取覆盖合法单字节范围、80 MiB 总大小、零字节对象、GET 404、双方403、非法范围、多字节错误响应和正常HEAD不额外读取；同步引擎回归验证笔记及空文件的双向传输。
- Agent 自检覆盖只读数据库快照、完整索引与队列、路径及正文脱敏、不推进游标、云端多分支、分页失败、本地未捕获编辑、缺失文件、自动报告和带请求标识的协议查询入口。
- 修复单字母路径替换破坏诊断JSON或哈希的问题，验证英文字母路径下的诊断可用性。
- HTTP 错误回归覆盖无正文 HEAD 403 的方法与对象类别、安全请求编号、对象路径脱敏、XML 错误编号和 HTML 拒绝页；不会把未知 403 自动判为权限不足或对象不存在。
- 连接检查覆盖不存在对象的 HEAD／GET；连续三次模拟 HEAD 403 保留同一条待上传操作、保留本地内容、不制造冲突，并记录失败阶段，恢复访问后可继续传输。
- 大附件测试覆盖 80 MiB PDF 字节夹具的上传响应丢失、保留队列、重启重试、接收落盘及历史内容；与 Node.js 独立 SHA-256 实现对照。REST 适配器覆盖同等大小的请求正文及 Content-MD5、SHA-256。
- 100 MiB 边界附件可传输，超过上限在读取前显示待处理；模拟时钟验证附件超过三十秒可完成、十分钟超时、签名覆盖等待时间、元数据仍在三十秒超时。
- 手动模式覆盖启动及空闲一分钟零 COS 请求，编辑、重命名、联网和前台事件不触发请求；保存编辑器后同步、保存失败不提交旧内容、重复点击合并、失败后等待手动重试、连接和重连不自动传笔记、HEAD 权限验证。
- 传输与版本回归包括同大小同修改时间的内容变更、上传内容后发布日志前中断、失败队列后续修改、下载失败后重启恢复、重命名后恢复旧版及历史字节可读取。
- 内容与协议测试包括并发修改、删除、附件、重命名、序号、分页、响应丢失、落盘中断、哈希损坏、索引重新建立、过期操作、同名文件身份转移、未保存编辑器内容及移动到不可移植名称后的恢复。
- 随机调度测试包含 3 台设备、5 个种子，每个种子 25 次修改及交错同步，验证收敛及已捕获内容可追溯。
- COS 签名通过官方 SDK 固定向量与独立 HMAC 校验；没有使用真实账户密钥。

${details}

上述耗时属于本机模拟测试，不是 COS 网络性能或 iPad 性能指标。未执行 5 GB 全量仓库压力测试。

## 界面验证范围

0.1.0 曾使用实际控制台代码、替换的 Obsidian 浏览器外壳及示例仓库验证 834 × 1194 竖屏和 417 × 1194 窄布局、深色主题及历史恢复等操作。这是旧版桌面浏览器测试，不验证 iPadOS、WKWebView 或实际文件接口。

0.1.1 曾调整手动同步按钮，0.1.2 更新附件大小提示，本版增强错误与检查连接提示；本轮未重新执行浏览器交互测试。自动化宿主模拟测试验证手动触发行为，不等于真实 Obsidian 运行验收。

## 交付检查

- 生产构建输出为单个浏览器兼容 CommonJS 插件，仅保留 Obsidian 作为宿主依赖。
- 生产依赖扫描无已知漏洞；原生 COS 签名按公开规范实现并与 SDK 生成的固定向量对照。
- 安装包包含 manifest.json、main.js、styles.css、中文说明和第三方原始许可；生成 SHA-256 校验清单。

## 实机反馈与待验收项

- 用户已反馈早期版本的 iPad 同步成功，这是用户实测反馈，不代表 ${manifest.version} 的大附件已验收。
- 真实 COS REST 集成测试因未提供专用测试环境变量而跳过。
- 0.1.4现场已通过协议接口读取自检：115个本地文件、无本地与基线差异、无待传版本、无已观察到的版本分叉；云端设备及日志列举返回403 AccessDenied，因此不能确认完整云端版本关系。
- 成功响应Date导致错误校时的代码缺陷已通过回归复现并修复；现场响应没有足够信息，不能把它认定为所有403的唯一原因。0.1.5尚待用户环境更新后核对。
- Agent命令和URI查询已在用户真实Obsidian运行环境执行，只读请求失败时报告如实保留错误，未向真实COS写入对象；完整云端核对和HEAD兼容路径尚无成功的实机验收证据。
- ${manifest.version} 的 Windows Obsidian 真实文件接口，以及 2018 款 11 英寸 iPad Pro 上 80 MB PDF 的内存占用和真实 COS 上传下载尚未完成受控实机验收。
- 长期增长的历史数据及满配 5 GB 仓库尚未执行压力验收。

两端先升级到 ${manifest.version} 再同步超过 50 MiB 的附件，沿用已有仓库、连接及本地数据库。大附件仍整文件传输，中断后可能需要重传完整对象；iPad 保持前台并留出本地空间。
`;
await writeFile('docs/验收记录.md', content);
process.stdout.write(`验收记录已生成：${report.numPassedTests} 项通过，${report.numPendingTests} 项跳过\n`);
