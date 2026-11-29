# COS 云仓库

通过腾讯云 COS 私有存储桶，在 Windows 与 iPad 的 Obsidian 仓库之间手动同步笔记和附件。当前版本为 **0.1.1 手动同步测试版**，不需要额外服务器。

[GitHub 仓库](https://github.com/www-s-y/obsidian-cos-console) · [下载安装文件](https://github.com/www-s-y/obsidian-cos-console/releases/tag/0.1.1)

## 已实现的功能

- 文件与文件夹的创建、修改、删除、移动、重命名同步，支持空目录和二进制附件。
- 仅点击「立即同步」或执行对应命令时双向同步；启动、编辑、联网及回到前台均不自动访问 COS。失败后保留队列，等待手动重试。
- 持久化发送队列、顺序日志、重复操作去重、下载 SHA-256 校验、崩溃后的文件操作恢复。
- 普通 Markdown 的保守三方合并；同段冲突、删除与修改并发、附件冲突进入冲突中心。
- 云端目录浏览、搜索、完整分支历史、文本差异、历史下载、删除恢复与手动合并。
- 中文控制台、明暗主题、触控布局、脱敏诊断导出。

## 安装与首次使用

最低要求为 **Obsidian 1.11.4**。两端建议更新到当前稳定版，运行环境须支持 Web Locks。目标移动设备为 2018 款 11 英寸 iPad Pro。

### Windows 安装

1. 从 [0.1.1 发布页](https://github.com/www-s-y/obsidian-cos-console/releases/tag/0.1.1) 下载 `cos-cloud-console-0.1.1.zip`，解压出 `cos-cloud-console` 文件夹。
2. 将文件夹放入你的笔记仓库 `.obsidian/plugins/`。使用自定义配置目录时，替换 `.obsidian`。
3. 确认结构为 `.obsidian/plugins/cos-cloud-console/main.js`、`manifest.json`、`styles.css`。
4. 在 Obsidian「设置 → 第三方插件」中允许第三方插件，刷新插件列表并启用「COS 云仓库」。
5. 打开插件设置，填写 COS 信息，先检查连接，再选择「建立新仓库（PC）」，然后点击「立即同步」上传。传输期间请保持应用在前台。
6. 在控制台选择「连接另一台设备」，复制不含密钥的连接信息。

### iPad 安装

对于未进入 Obsidian 社区目录的插件，推荐使用社区插件 **BRAT** 安装 GitHub 发布版：

1. 在 iPad 的 Obsidian 社区插件目录安装并启用 **Obsidian42 - BRAT**。
2. 打开 BRAT 设置，选择 **Add beta plugin**，填入 `https://github.com/www-s-y/obsidian-cos-console`。版本可选最新版本或 `0.1.1`。
3. 安装完成后，在 Obsidian 第三方插件设置中启用「COS 云仓库」。
4. 在插件设置导入 PC 导出的连接信息，填写本设备的 SecretId 和 SecretKey，选择「加入现有仓库」。
5. 点击「立即同步」接收 PC 已上传的笔记。iPad 仓库可为空；若已有同名且内容不同的笔记，插件保留双方，等待手动处理。

安装资源通过 GitHub Release 提供，包含独立的 `main.js`、`manifest.json`、`styles.css`。本插件尚未进入 Obsidian 社区目录，需要通过 BRAT 或手动安装。

### 从 0.1.0 升级与日常使用

两端都升级到 0.1.1：BRAT 检查并安装更新，或在 Windows 关闭插件后替换 `main.js`、`manifest.json`、`styles.css`，再重新启用。沿用原来的桶、前缀、仓库标识、密钥和本地数据库，**不要重新建立仓库、删除配置或清空缓存**。仍运行 0.1.0 的设备会继续轮询。

在 PC 修改后点击「立即同步」，再在 iPad 点击「立即同步」接收；反向操作相同。每次都是双向同步。Windows 可在「设置 → 快捷键」为「COS 云仓库：立即同步」绑定按键；iPad 可在控制台点击按钮或从命令面板执行。手动检查连接、预览未缓存的历史内容、恢复或解决冲突也会访问 COS，并按腾讯云规则计费。

不要让 iCloud、Obsidian Sync 或其他同步插件同时管理同一个本地仓库。可以分别建立本地仓库，由本插件通过 COS 交换内容。

## 腾讯云 COS 配置

详细步骤见 [COS 配置说明](docs/COS配置.md)。插件设置填写：

| 字段 | 示例或说明 |
| --- | --- |
| 存储桶名称 | `notes-1250000000`，包含 APPID |
| 地域 | `ap-shanghai`，须与桶实际地域一致 |
| 独立前缀 | `obsidian`，插件会在其下建立独立仓库标识目录 |
| 仓库标识 | PC 创建时自动生成，其他设备通过连接信息导入 |
| SecretId / SecretKey | 具备目标桶与前缀权限的 CAM 凭据 |

SecretKey 通过 Obsidian `SecretStorage` 保存，普通 `data.json` 只存其引用。连接信息不包含 SecretKey，每台设备单独输入。该设计不提供端到端加密，也不隔离同一 Obsidian 环境中的其他插件。

检查连接会创建一个小型探测对象。插件不申请删除权限，探测对象会留在自己的 `probes/` 目录。

## 内容、历史与恢复

- 同步 Obsidian Vault 已加载的用户文件和目录；排除配置目录、`.git`、`.trash`、`.cos-local`、大小写移动临时项及 `COS 本地导出/`。
- 单文件上限 **50 MiB**。超限或不可移植路径会显示待处理，不能被算作同步完成。
- 已记录的移动会保留到路径可同步为止；若出现无法识别的超限或不兼容新文件，会暂缓推断其他缺失文件的删除，避免把未识别的移动误当成删除。
- 相同大小、相同修改时间不等同于相同内容。每次手动同步先保存打开的 Markdown 编辑器，再扫描本地文件并核对内容 SHA-256。
- 历史以手动同步捕获并发布的文件版本为单位。两次同步间的每次保存不会各自形成云端版本；时间只用于展示，不决定覆盖顺序。
- 云端保存原始内容快照、版本元数据及日志。文件树由插件重建，COS 桶中的对象名不是原笔记目录树。
- 历史恢复会新增版本；下载与诊断保存在本地 `COS 本地导出/`，该目录不会同步。
- 文件夹历史只代表目录本身；恢复已删除目录内的文件，需要分别恢复各文件版本，不提供整库时间点快照。
- 首版不清理旧日志、快照和删除标记。存储随历史增长；不要给有效仓库前缀设置自动过期规则。

## 冲突处理

只有普通 Markdown、共同基础可读取、路径可判定且修改不重叠时才自动合并。超过 2 MiB 的 Markdown、Canvas、绘图文件、二进制附件和有歧义的修改保留版本，交由用户处理。

进入「冲突中心 → 比较并处理」，选择要采用的版本，或编辑普通 Markdown 的合并结果。结果提交前会重新拉取和核对分支；出现新修改时拒绝过期提交。解决结果作为新版本传播，旧内容继续可查。

有冲突时，设备可暂时保留各自显示的内容；插件不会把这种状态称为全部同步完成。所有冲突解决、队列清空且无阻塞项目后，设备应收敛到相同内容。

## 运行边界与验证状态

- iPadOS 可挂起应用，同步期间请保持前台；中断后回到应用，再点击「立即同步」继续。
- Markdown 更新通过 `Vault.process` 再次核对内容，并检查打开编辑器中的未保存文字；附件采用写前校验。其他程序或不遵守 Obsidian 文件协调机制的插件同时改写同一附件，不属于可保证的原子写入范围。
- 多文件移动不是一次文件系统原子事务；中途中断通过持久化任务恢复，操作期间可能短暂存在两个路径。
- 索引丢失后重新加入不会把本地缺失当成云端删除。不要为了排错直接清空尚有待上传内容的数据库或缓存。
- 自动化测试覆盖一万份小文件和 50 MiB 附件，**不代表已测过 5 GB 实际笔记仓库**。
- 77 项自动化测试通过，另 1 项真实 COS 集成测试因没有专用测试凭据而跳过。用户已反馈 0.1.0 的 iPad 同步成功；0.1.1 尚未完成受控的 Windows Obsidian 与目标 iPad 实机验收。

测试与待验收项见 [验收记录](docs/验收记录.md)。协议和故障排查见 [同步协议](docs/同步协议.md)、[故障排查](docs/故障排查.md)。

## 构建与测试

需要 Node.js 20.19+ 或受支持的更新版本：

```powershell
npm ci
npm run check
npm test
npm run package
```

`npm run package` 生成安装 ZIP、单独的发布资源及 SHA-256 清单。`node scripts/preview.mjs` 启动仅使用示例数据的控制台测试页，不连接真实 COS。浏览器测试替换了 Obsidian 外壳，不能代替实机测试。

若设置专用测试环境变量 `COS_TEST_BUCKET`、`COS_TEST_REGION`、`COS_TEST_SECRET_ID`、`COS_TEST_SECRET_KEY`，可运行 `npm run test:cos`。测试仅写入 `cos-console-integration-tests/<随机标识>/`，不自动删除对象，不要把凭据写进源码或命令历史。

## 开源参考

- [Remotely Save](https://github.com/remotely-save/remotely-save)：COS 接入及移动端经验，未使用其受限授权的高级合并实现。
- [Self-hosted LiveSync](https://github.com/vrtmrz/obsidian-livesync)：日志交换、版本来源与故障恢复设计参考。
- [Sync Engine](https://github.com/hesprs/sync-engine)：同步调度及存储适配参考。
- [腾讯云 COS 签名规范](https://cloud.tencent.com/document/product/436/7778)：原生签名实现依据；固定测试向量与官方 SDK 对照。

发布包中的第三方许可见 `第三方许可.md`。本项目没有复制上述插件的同步实现。
