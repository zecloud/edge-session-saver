import { resolve } from 'node:path';
import { copyFileSync, mkdirSync, existsSync } from 'node:fs';
import { defineConfig, type Plugin } from 'vite';

const projectRoot = resolve(__dirname);
const srcRoot = resolve(projectRoot, 'src');
const outDir = resolve(projectRoot, 'dist');

function copyStaticAssets(): Plugin {
  return {
    name: 'copy-static-assets',
    apply: 'build',
    closeBundle() {
      mkdirSync(outDir, { recursive: true });
      copyFileSync(resolve(srcRoot, 'manifest.json'), resolve(outDir, 'manifest.json'));

      const iconsSrc = resolve(srcRoot, 'icons');
      if (existsSync(iconsSrc)) {
        const iconsOut = resolve(outDir, 'icons');
        mkdirSync(iconsOut, { recursive: true });
        for (const size of [16, 32, 48, 128]) {
          const file = `icon-${size}.png`;
          const from = resolve(iconsSrc, file);
          if (existsSync(from)) copyFileSync(from, resolve(iconsOut, file));
        }
      }
    },
  };
}

export default defineConfig({
  root: srcRoot,
  publicDir: false,
  resolve: {
    alias: { '@': srcRoot },
  },
  build: {
    outDir,
    emptyOutDir: true,
    target: 'es2022',
    minify: false,
    sourcemap: true,
    rollupOptions: {
      input: {
        background: resolve(srcRoot, 'background/index.ts'),
        popup: resolve(srcRoot, 'popup/popup.html'),
        transfer: resolve(srcRoot, 'transfer/transfer.html'),
      },
      output: {
        entryFileNames: (chunk) =>
          chunk.name === 'background' ? 'background.js' : 'assets/[name].js',
        chunkFileNames: 'assets/[name].js',
        assetFileNames: 'assets/[name][extname]',
      },
    },
  },
  plugins: [copyStaticAssets()],
});
