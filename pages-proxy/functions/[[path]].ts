/**
 * Cloudflare Pages Functions 入口：捕获所有路径，复用 workers/ai-proxy 的代理逻辑
 * 访问地址：https://xuansu-go-ai-proxy.pages.dev
 */
import { handleRequest } from '../../workers/ai-proxy/src/index';
import type { Env } from '../../workers/ai-proxy/src/lib';

interface PagesFunctionContext {
  request: Request;
  env: unknown;
}

export const onRequest = (context: PagesFunctionContext): Promise<Response> =>
  handleRequest(context.request, context.env as Env);
