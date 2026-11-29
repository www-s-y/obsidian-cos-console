# GitHub Actions 构建示例

发布源码和安装包只需要仓库权限。通过 Git 推送实际工作流还需要凭据具备 `workflow` 权限；本次发布不增加该权限。

如需自动构建，可在 GitHub 仓库网页中创建 `.github/workflows/build.yml`，填入以下配置。工作流只读取源码、运行测试并上传构建产物，不自动发布 Release。

```yaml
name: 构建与测试
on:
  push:
  pull_request:
  workflow_dispatch:
permissions:
  contents: read
jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: '22'
          cache: npm
      - run: npm ci
      - run: npm test
      - run: npm audit --omit=dev
      - run: npm run package
      - uses: actions/upload-artifact@v4
        with:
          name: COS云仓库安装包
          path: dist/
```
