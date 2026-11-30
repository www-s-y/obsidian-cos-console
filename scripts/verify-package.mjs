import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { unzipSync } from 'fflate';
const manifest = JSON.parse(await readFile('manifest.json', 'utf8'));
const archive = unzipSync(new Uint8Array(await readFile(`dist/${manifest.id}-${manifest.version}.zip`)));
for (const name of ['main.js', 'manifest.json', 'styles.css']) {
  assert.deepEqual(Buffer.from(archive[`${manifest.id}/${name}`]), await readFile(name));
}
assert.equal(manifest.isDesktopOnly, false);
assert.equal(manifest.minAppVersion, '1.11.4');
const code = await readFile('main.js', 'utf8');
new Function(code);
const imports = [...new Set([...code.matchAll(/\brequire\(["']([^"']+)["']\)/g)].map(match => match[1]))];
assert.deepEqual(imports, ['obsidian']);
for (const line of (await readFile('dist/SHA256SUMS.txt', 'utf8')).trim().split('\n')) {
  const [expected, name] = line.split('  ');
  const actual = createHash('sha256').update(await readFile(`dist/${name}`)).digest('hex');
  assert.equal(actual, expected);
}
assert.ok(archive[`${manifest.id}/第三方许可.md`]);
assert.ok(archive[`${manifest.id}/文档/验收记录.md`]);
assert.deepEqual(Buffer.from(archive[`${manifest.id}/工具/inspect-vault.mjs`]), await readFile('scripts/inspect-vault.mjs'));
process.stdout.write('安装包结构、文件字节、移动端声明、宿主依赖和 SHA-256 校验通过\n');
