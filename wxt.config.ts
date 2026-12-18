import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { defineConfig } from 'wxt';

const rootDir = path.dirname(fileURLToPath(import.meta.url));
const contentShimPath = path.join(rootDir, 'src', 'entrypoints', 'content', 'context-shim.ts');

export default defineConfig({
  srcDir: 'src',
  extensionApi: 'chrome',
  modules: ['@wxt-dev/module-react'],
  hooks: {
    'vite:build:extendConfig'(entrypoints, viteConfig) {
      if (entrypoints.some((e) => e.type === 'content-script' && e.name === 'content')) {
        const existing = viteConfig.resolve?.alias;
        const shimAlias = { find: /^wxt\/client$/, replacement: contentShimPath };
        viteConfig.resolve ??= {};
        if (Array.isArray(existing)) {
          viteConfig.resolve.alias = [shimAlias, ...existing];
        } else if (existing && typeof existing === 'object') {
          viteConfig.resolve.alias = [
            shimAlias,
            ...Object.entries(existing).map(([find, replacement]) => ({ find, replacement })),
          ];
        } else {
          viteConfig.resolve.alias = [shimAlias];
        }
      }
    },
  },
  manifest: {
    name: '传彩笔 CAIBI',
    description: '看图反推提示词',
    permissions: ['storage', 'contextMenus'],
    host_permissions: ['<all_urls>'],
    action: {
      default_title: '传彩笔 CAIBI — 点击打开视觉逆向 HUD',
    },
    icons: {
      '16': '/icon-16.png',
      '48': '/icon-48.png',
      '128': '/icon-128.png',
    },
    web_accessible_resources: [
      {
        resources: ['hud.js', 'badge.js'],
        matches: ['<all_urls>'],
      },
    ],
  },
});
