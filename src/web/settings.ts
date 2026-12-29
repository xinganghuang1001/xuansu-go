export interface AppSettings {
  /** Cloudflare Worker 代理地址；开发环境默认 /api（Vite 代理到 127.0.0.1:8787） */
  proxyBase: string;
  /** 指定 AI 后端 id；空字符串 = 自动（主源优先，失败切备援） */
  backendId: string;
}

const KEY = 'xuansu-go:settings:v1';

export function defaultProxyBase(): string {
  // 开发环境走 Vite 代理（/api → 127.0.0.1:8787）；
  // 生产（GitHub Pages）默认指向已部署的 Cloudflare Pages Functions 代理（*.pages.dev 在部分网络可达）
  return import.meta.env.DEV ? '/api' : 'https://xuansu-go-ai-proxy.pages.dev';
}

export function loadSettings(): AppSettings {
  const fallback: AppSettings = { proxyBase: defaultProxyBase(), backendId: '' };
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Partial<AppSettings>;
    return {
      proxyBase: typeof parsed.proxyBase === 'string' ? parsed.proxyBase : fallback.proxyBase,
      backendId: typeof parsed.backendId === 'string' ? parsed.backendId : '',
    };
  } catch {
    return fallback;
  }
}

export function saveSettings(settings: AppSettings): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(settings));
  } catch {
    /* 隐私模式等场景忽略 */
  }
}
