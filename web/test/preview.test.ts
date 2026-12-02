import type { Connect, PreviewServer, UserConfigFnObject } from 'vite';
import { afterEach, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';

vi.mock('node:fs', async (original) => ({ ...await original<object>(), readFileSync: vi.fn() }));
vi.mock('@vitejs/plugin-react', () => ({ default: () => ({ name: 'react-test' }) }));
vi.mock('@tailwindcss/vite', () => ({ default: () => ({ name: 'tailwind-test' }) }));
afterEach(() => { vi.unstubAllEnvs(); vi.resetModules(); });

async function middleware(allowed?: string) {
  if (allowed !== undefined) vi.stubEnv('ALLOWED_HOSTS', allowed);
  vi.mocked(readFileSync).mockReturnValue('<html><head></head><body>Pliego</body></html>');
  const { default: exported } = await import('../preview-config');
  const config = (exported as UserConfigFnObject)({ command: 'serve', mode: 'production', isPreview: true });
  expect((exported as UserConfigFnObject)({ command: 'serve', mode: 'development', isPreview: false }).appType).toBe('spa');
  const plugin = (config.plugins as { name: string; configurePreviewServer?: (server: PreviewServer) => () => void }[]).find((plugin) => plugin.name === 'secure-preview-html')!;
  const handlers: Connect.NextHandleFunction[] = [];
  const finish = plugin.configurePreviewServer!({ config: { root: '/app', build: { outDir: 'dist' } }, middlewares: { use: (handler: Connect.NextHandleFunction) => handlers.push(handler) } } as unknown as PreviewServer); finish();
  return (url: string | undefined, host = 'localhost:55173', method: string | undefined = 'GET', fallback = false) => {
    const headers: Record<string, unknown> = {}; const end = vi.fn(); const next = vi.fn(); let status = 0;
    const response = { writeHead: (code: number, values: object) => { status = code; Object.assign(headers, values); }, setHeader: (name: string, value: unknown) => { headers[name] = value; }, end };
    handlers[fallback ? 1 : 0]!({ url, method, headers: { host } } as never, response as never, next);
    return { headers, end, next, status };
  };
}

it('sirve HTML con nonce distinto y no cacheable, también en HEAD', async () => {
  const request = await middleware(); const first = request('/entrar'); const second = request('/');
  expect(first.status).toBe(200); expect(first.headers['Cache-Control']).toContain('no-store'); expect(first.headers['Content-Security-Policy']).toContain('nonce-'); expect(first.headers['Content-Security-Policy']).not.toBe(second.headers['Content-Security-Policy']);
  expect(first.end).toHaveBeenCalledWith(expect.stringContaining('csp-nonce')); expect(request('/index.html', 'localhost', 'HEAD').end).toHaveBeenCalledWith(undefined);
  expect(request(undefined).status).toBe(200);
});

it('valida Host, rutas malformadas y deja API y WebSocket al proxy', async () => {
  const request = await middleware(' localhost , pliego.duckdns.org ');
  for (const host of ['otro.test', '', 'localhost/otro', '[malformado]', '[:::]']) expect(request('/', host).status).toBe(403);
  expect(request('/%ZZ').status).toBe(400); expect(request('/', 'pliego.duckdns.org').status).toBe(200);
  for (const path of ['/api', '/api/projects', '/collab']) expect(request(path).next).toHaveBeenCalled();
  expect(request('/', 'localhost', 'POST').next).toHaveBeenCalled();
});

it('robots y sitemap no caen en el HTML, y solo assets con hash son inmutables', async () => {
  const request = await middleware(); expect(request('/robots.txt').end).toHaveBeenCalledWith(expect.stringContaining('User-agent'));
  expect(request('/robots.txt', 'localhost', 'HEAD').end).toHaveBeenCalledWith(undefined); expect(request('/sitemap.xml').status).toBe(404);
  expect(request('/assets/index-abcdefgh.js').headers['Cache-Control']).toContain('immutable'); expect(request('/fonts/fonts.css').headers['Cache-Control']).toBe('public, max-age=3600');
  expect(request('/ausente', 'localhost', 'GET', true).status).toBe(404); expect(request('/ausente', 'localhost', 'HEAD', true).end).toHaveBeenCalledWith(undefined);
});
