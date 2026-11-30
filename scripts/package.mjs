import { mkdir, readFile, writeFile, copyFile, readdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { strToU8, zipSync } from 'fflate';

const manifest = JSON.parse(await readFile('manifest.json', 'utf8'));
await mkdir('dist', { recursive: true });
const entries = {};
const checksums = [];
for (const file of ['main.js', 'manifest.json', 'styles.css']) {
  const bytes = new Uint8Array(await readFile(file));
  entries[manifest.id + '/' + file] = bytes;
  await copyFile(file, join('dist', file));
  checksums.push(createHash('sha256').update(bytes).digest('hex') + '  ' + file);
}
entries[manifest.id + '/安装说明.md'] = new Uint8Array(await readFile('README.md'));
const inspector = new Uint8Array(await readFile('scripts/inspect-vault.mjs'));
entries[manifest.id + '/工具/inspect-vault.mjs'] = inspector;
await writeFile('dist/inspect-vault.mjs', inspector);
checksums.push(createHash('sha256').update(inspector).digest('hex') + '  inspect-vault.mjs');
let licenses = '# 第三方许可\n\n以下为发布包所用依赖的原始许可文本，按上游要求保留。\n';
const lock = JSON.parse(await readFile('package-lock.json', 'utf8'));
for (const [root, metadata] of Object.entries(lock.packages)) {
  if (!root.startsWith('node_modules/') || metadata.dev) continue;
  try {
    const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
    const files = await readdir(root);
    const license = files.find(file => /^licen[sc]e(?:\.|$)/iu.test(file));
    licenses += `\n## ${pkg.name} ${pkg.version}\n\n许可：${pkg.license ?? '参见原文'}\n\n`;
    if (license) licenses += '```text\n' + await readFile(join(root, license), 'utf8') + '\n```\n';
    else licenses += `原包未附许可文件，许可声明以该包的 package.json 为准。\n`;
  } catch (error) { if (!metadata.optional) throw error; }
}
entries[manifest.id + '/第三方许可.md'] = strToU8(licenses);
for (const name of await readdir('docs')) if (name.endsWith('.md')) entries[manifest.id + '/文档/' + name] = new Uint8Array(await readFile(join('docs', name)));
const zip = zipSync(entries, { level: 9 });
const zipName = `${manifest.id}-${manifest.version}.zip`;
await writeFile(join('dist', zipName), zip);
checksums.push(createHash('sha256').update(zip).digest('hex') + '  ' + zipName);
await writeFile('dist/SHA256SUMS.txt', checksums.join('\n') + '\n');
await writeFile('dist/第三方许可.md', licenses);
process.stdout.write(`安装包已生成：dist/${zipName}\n`);
