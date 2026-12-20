/**
 * 独立于 sourceAccess.ts 的源码懒加载清单：Vite 的 import.meta.glob 会排除
 * 自身所在模块，因此单独放在这里，再由 sourceAccess.ts 用 ?raw 补回本文件。
 */
export const SOURCE_MODULES = import.meta.glob(
  ['/src/**/*.{ts,tsx,css,md,json}', '/index.html', '/源码架构.md'],
  { query: '?raw', import: 'default' },
) as Record<string, () => Promise<string>>
