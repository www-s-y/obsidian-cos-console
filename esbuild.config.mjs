import { build, context } from 'esbuild';
const options = {
  entryPoints: ['src/main.ts'], bundle: true, platform: 'browser', format: 'cjs',
  target: ['es2020', 'safari15'], external: ['obsidian'], outfile: 'main.js',
  logLevel: 'info', minify: true, legalComments: 'eof',
};
if (process.argv.includes('--watch')) await (await context(options)).watch();
else await build(options);
