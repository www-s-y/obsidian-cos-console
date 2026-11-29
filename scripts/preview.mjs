import { build } from 'esbuild';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
const root = resolve('test-results/preview');
await mkdir(root, { recursive: true });
await build({ entryPoints: ['tests/browser/preview.ts'], bundle: true, format: 'esm', platform: 'browser', target: 'es2022', outfile: root + '/app.js', alias: { obsidian: resolve('tests/browser/obsidian.ts') }, logLevel: 'info' });
await writeFile(root + '/styles.css', await readFile('tests/browser/theme.css', 'utf8') + '\n' + await readFile('styles.css', 'utf8'));
await writeFile(root + '/index.html', '<!doctype html><html lang="zh-CN"><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>COS 云仓库 · 界面测试</title><link rel="stylesheet" href="styles.css"><body><div class="test-banner"><span>界面测试 · 示例数据 · 不连接真实 COS</span><button id="theme">切换明暗</button></div><main id="app">正在准备示例仓库…</main><script type="module" src="app.js"></script></body></html>');
const server = createServer(async (request, response) => {
  const name = request.url?.split('?')[0];
  const file = name === '/' || name === '/index.html' ? 'index.html' : name === '/app.js' ? 'app.js' : name === '/styles.css' ? 'styles.css' : undefined;
  if (!file) { response.writeHead(404).end(); return; }
  response.setHeader('Content-Type', file.endsWith('.js') ? 'text/javascript; charset=utf-8' : file.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/html; charset=utf-8');
  response.end(await readFile(root + '/' + file));
});
if (!process.argv.includes('--build-only')) server.listen(4173, '127.0.0.1', () => process.stdout.write('界面测试：http://127.0.0.1:4173\n'));
