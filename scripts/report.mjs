import { readFile, writeFile } from 'node:fs/promises';
const manifest = JSON.parse(await readFile('manifest.json', 'utf8'));
const report = JSON.parse(await readFile('test-results/unit-results.json', 'utf8'));
const assertions = report.testResults.flatMap(file => file.assertionResults);
const scale = assertions.filter(test => test.fullName.includes('一万文件') || test.fullName.includes('50 MiB 边界'));
const details = scale.map(test => `- ${test.fullName}：${test.status === 'passed' ? '通过' : test.status}，约 ${Math.round(test.duration ?? 0)} 毫秒。`).join('\n');
const content = `# 验收记录

日期：2026-11-29。版本：${manifest.version} 手动同步测试版。

## 自动化验证

- 环境：Windows，Node.js ${process.version}，内存对象存储、模拟 Obsidian 宿主与文件系统及 IndexedDB 实现。
- 共 ${report.numTotalTests} 项：${report.numPassedTests} 项通过、${report.numPendingTests} 项跳过、${report.numFailedTests} 项失败。
- TypeScript 严格类型检查通过。
- 手动模式覆盖启动及空闲一分钟零 COS 请求，编辑、重命名、联网和前台事件不触发请求；保存编辑器后同步、保存失败不提交旧内容、重复点击合并、失败后等待手动重试、连接和重连不自动传笔记、HEAD 权限验证。
- 传输与版本回归包括同大小同修改时间的内容变更、上传内容后发布日志前中断、失败队列后续修改、下载失败后重启恢复、重命名后恢复旧版及历史字节可读取。
- 内容与协议测试包括并发修改、删除、附件、重命名、序号、分页、响应丢失、落盘中断、哈希损坏、索引重新建立、过期操作、同名文件身份转移、未保存编辑器内容及移动到不可移植名称后的恢复。
- 随机调度测试包含 3 台设备、5 个种子，每个种子 25 次修改及交错同步，验证收敛及已捕获内容可追溯。
- COS 签名通过官方 SDK 固定向量与独立 HMAC 校验；没有使用真实账户密钥。

${details}

上述耗时属于本机模拟测试，不是 COS 网络性能或 iPad 性能指标。未执行 5 GB 全量仓库压力测试。

## 界面验证范围

0.1.0 曾使用实际控制台代码、替换的 Obsidian 浏览器外壳及示例仓库验证 834 × 1194 竖屏和 417 × 1194 窄布局、深色主题及历史恢复等操作。这是旧版桌面浏览器测试，不验证 iPadOS、WKWebView 或实际文件接口。

0.1.1 的按钮和提示文案已调整，本轮未重新执行浏览器交互测试。自动化宿主模拟测试验证手动触发行为，不等于真实 Obsidian 运行验收。

## 交付检查

- 生产构建输出为单个浏览器兼容 CommonJS 插件，仅保留 Obsidian 作为宿主依赖。
- 生产依赖扫描无已知漏洞；原生 COS 签名按公开规范实现并与 SDK 生成的固定向量对照。
- 安装包包含 manifest.json、main.js、styles.css、中文说明和第三方原始许可；生成 SHA-256 校验清单。

## 实机反馈与待验收项

- 用户已反馈 0.1.0 的 iPad 同步成功，这是用户实测反馈，不代表 0.1.1 已验收。
- 真实 COS REST 集成测试因未提供专用测试环境变量而跳过。
- 0.1.1 的 Windows Obsidian 安装与真实文件接口、2018 款 11 英寸 iPad Pro 的内存、耗电、密钥存储及手动重试尚未完成受控实机验收。
- 长期增长的历史数据及满配 5 GB 仓库尚未执行压力验收。

升级沿用已有仓库、连接及本地数据库。两端更新后，可用少量测试笔记检查双向手动同步、断网重试、附件和历史恢复；保留独立备份。
`;
await writeFile('docs/验收记录.md', content);
process.stdout.write(`验收记录已生成：${report.numPassedTests} 项通过，${report.numPendingTests} 项跳过\n`);
