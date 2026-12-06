import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { DomainError } from '../../core/errors.ts';
import type { AnnotationService } from './annotation-service.ts';
import { serveDemo } from './demo.ts';

export interface ApiServerOptions {
  service: AnnotationService;
  /** 请求体上限，默认 1MB */
  maxBodyBytes?: number;
  corsOrigin?: string;
  protectSearchQuota?: boolean;
  /** 用量快照，供 /api/usage 展示 */
  usage?: () => unknown;
  /** 已启用的核验层名称，供 /health 诊断当前装配了哪些检索/语义层 */
  layers?: readonly string[];
}

interface JsonBody {
  [key: string]: unknown;
}

function readJson(req: IncomingMessage, maxBytes: number): Promise<JsonBody> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;

    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new DomainError('PAYLOAD_TOO_LARGE', '请求体超出大小限制'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (raw.trim().length === 0) {
        resolve({});
        return;
      }
      try {
        const parsed: unknown = JSON.parse(raw);
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(new DomainError('INVALID_JSON', '请求体必须是 JSON 对象'));
          return;
        }
        resolve(parsed as JsonBody);
      } catch {
        reject(new DomainError('INVALID_JSON', '请求体不是合法 JSON'));
      }
    });

    req.on('error', reject);
  });
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

function statusForError(error: DomainError): number {
  if (error.code === 'PAYLOAD_TOO_LARGE') return 413;
  if (error.code.endsWith('_NOT_FOUND')) return 404;
  return 400;
}

export function createApiServer(options: ApiServerOptions): Server {
  const maxBodyBytes = options.maxBodyBytes ?? 1024 * 1024;
  const corsOrigin = options.corsOrigin ?? '*';
  const { service } = options;

  return createServer(async (req, res) => {
    res.setHeader('access-control-allow-origin', corsOrigin);
    res.setHeader('access-control-allow-methods', 'GET,POST,OPTIONS');
    res.setHeader('access-control-allow-headers', 'content-type');

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const url = new URL(req.url ?? '/', 'http://localhost');
    const path = url.pathname;

    try {
      if (req.method === 'GET' && await serveDemo(path, res)) return;
      const origin = req.headers.origin;
      if (options.protectSearchQuota && req.method === 'POST' &&
          (path === '/api/annotate' || path === '/api/pre-annotate') &&
          origin !== undefined && origin !== corsOrigin &&
          !/^(?:chrome-extension:\/\/[a-p]{32}|https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?)$/.test(origin)) {
        sendJson(res, 403, { error: { code: 'ORIGIN_BLOCKED', message: '请通过本地插件或本地客户端核对。' } });
        return;
      }

      if (req.method === 'GET' && path === '/health') {
        sendJson(res, 200, { status: 'ok', layers: options.layers ?? [] });
        return;
      }

      if (req.method === 'GET' && path === '/api/usage') {
        sendJson(res, 200, options.usage ? options.usage() : { searches: 0, llmCalls: 0 });
        return;
      }

      if (req.method === 'POST' && path === '/api/annotate') {
        const body = await readJson(req, maxBodyBytes);
        const result = await service.annotate(body as never);
        sendJson(res, 200, result);
        return;
      }

      const evidenceMatch = /^\/api\/verdict\/([^/]+)\/evidence$/.exec(path);
      if (req.method === 'GET' && evidenceMatch) {
        const verdictId = decodeURIComponent(evidenceMatch[1] ?? '');
        sendJson(res, 200, { sources: service.getEvidence(verdictId) });
        return;
      }

      if (req.method === 'POST' && path === '/api/feedback') {
        const body = await readJson(req, maxBodyBytes);
        const feedback = service.submitFeedback(body as never);
        sendJson(res, 201, feedback);
        return;
      }

      if (req.method === 'POST' && path === '/api/clues/ingest') {
        const body = await readJson(req, maxBodyBytes);
        sendJson(res, 200, service.ingestClues(body as never));
        return;
      }

      if (req.method === 'POST' && path === '/api/pre-annotate') {
        const body = await readJson(req, maxBodyBytes);
        sendJson(res, 200, await service.preAnnotate(body as never));
        return;
      }

      sendJson(res, 404, { error: { code: 'NOT_FOUND', message: `未知路由: ${path}` } });
    } catch (error) {
      if (error instanceof DomainError) {
        sendJson(res, statusForError(error), {
          error: { code: error.code, message: error.message },
        });
        return;
      }
      sendJson(res, 500, {
        error: { code: 'INTERNAL_ERROR', message: '服务内部错误' },
      });
    }
  });
}
