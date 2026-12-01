// @vitest-environment jsdom
import { Blob as NodeBlob } from 'node:buffer';
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { base64ToBytes, decodeForm, fromUtf8, openRequest, randomBytes, REQUEST_ID_HEADER, sealResponse, SEALED_CONTENT_TYPE, SEALED_HEADER, utf8 } from '@latexweb/shared';
import { api, ApiRequestError, download, errorMessage, fetchApi, isApiError, useObjectUrl } from '../src/lib/api';

const state = vi.hoisted(() => ({ session: null as { txKey: Uint8Array; offsetMs: number } | null, clear: vi.fn() }));
vi.mock('../src/lib/session-key', () => ({ getSessionKey: () => state.session, serverNow: () => Date.now(), clearSessionKey: state.clear }));
const fetcher = vi.fn<typeof fetch>();
beforeEach(() => {
  state.session = { txKey: randomBytes(32), offsetMs: 0 };
  vi.stubGlobal('fetch', fetcher); fetcher.mockReset(); state.clear.mockClear();
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers(); });

function respond(data: unknown, status = 200, meta = { type: 'application/json' }) {
  fetcher.mockImplementation(async (input, init) => {
    const headers = new Headers(init?.headers);
    const id = headers.get(REQUEST_ID_HEADER)!;
    const bytes = headers.has(SEALED_HEADER) ? base64ToBytes(headers.get(SEALED_HEADER)!) : new Uint8Array(init!.body as ArrayBuffer);
    const opened = openRequest(state.session!.txKey, { method: init!.method!, url: String(input), id, sealed: bytes, now: Date.now() });
    const body = utf8(JSON.stringify(typeof data === 'function' ? data(opened) : data));
    return new Response(sealResponse(state.session!.txKey, id, status, meta, body) as BodyInit, { status, headers: { 'content-type': SEALED_CONTENT_TYPE, 'retry-after': '2', location: '/siguiente' } });
  });
}

it('cifra GET y PATCH, liga la respuesta al id y recupera metadatos de la descarga', async () => {
  respond({ projects: [] }); expect(await api('/projects')).toEqual({ projects: [] });
  expect(fetcher.mock.calls[0]![1]!.credentials).toBe('same-origin');
  respond((opened: { body: Uint8Array }) => JSON.parse(fromUtf8(opened.body)));
  expect(await api('/projects/p1', { method: 'PATCH', json: { name: 'Tesis privada' } })).toEqual({ name: 'Tesis privada' });
  const sent = fetcher.mock.calls.at(-1)![1]!.body as Uint8Array;
  expect(new TextDecoder().decode(sent)).not.toContain('Tesis privada');
  respond({}, 200, { type: 'application/pdf', disposition: 'attachment; filename="tesis.pdf"' } as { type: string });
  const response = await fetchApi('/api/compilations/c1/pdf', new AbortController().signal);
  expect(response.headers.get('content-disposition')).toContain('tesis.pdf');
  expect(response.headers.get('location')).toBe('/siguiente');
});

it('codifica archivos y campos en el formulario cifrado y admite 204 sin cuerpo', async () => {
  respond((opened: { body: Uint8Array }) => decodeForm(opened.body).map((part) => ({ name: part.name, filename: part.filename, value: fromUtf8(part.data) })));
  const blob = new NodeBlob(['contenido']) as Blob;
  expect(await api('/projects/import', { method: 'POST', form: [{ name: 'name', data: 'Tesis' }, { name: 'file', filename: 'main.tex', data: blob }] })).toEqual([{ name: 'name', value: 'Tesis' }, { name: 'file', filename: 'main.tex', value: 'contenido' }]);
  fetcher.mockResolvedValue(new Response(null, { status: 204 }));
  expect(await api('/auth/logout', { method: 'POST' })).toBeUndefined();
});

it('el bootstrap usa TLS sin clave y los errores de autenticación invalidan la sesión', async () => {
  state.session = null;
  await expect(api('/projects')).rejects.toMatchObject({ status: 401 });
  fetcher.mockImplementation(async () => Response.json({ google: true }));
  expect(await api('/auth/providers')).toEqual({ google: true });
  await api('/auth/login', { method: 'POST', json: { email: 'a@example.com' } });
  expect(fetcher.mock.calls.at(-1)![1]!.body).toContain('a@example.com');
  state.session = { txKey: randomBytes(32), offsetMs: 0 };
  for (const [code, everywhere] of [['unauthenticated', true], ['invalid_seal', false]] as const) {
    fetcher.mockResolvedValue(Response.json({ error: code, message: 'Reingresa' }, { status: 401 }));
    await expect(api('/projects')).rejects.toMatchObject({ code }); expect(state.clear).toHaveBeenLastCalledWith(everywhere);
  }
});

it('rechaza sellos alterados, errores de red y respuestas de error ilegibles', async () => {
  fetcher.mockResolvedValue(new Response(new Uint8Array(50), { headers: { 'content-type': SEALED_CONTENT_TYPE } }));
  await expect(api('/projects')).rejects.toMatchObject({ code: 'invalid_seal' });
  fetcher.mockRejectedValue(new Error('offline')); await expect(api('/projects')).rejects.toMatchObject({ code: 'network_error' });
  fetcher.mockRejectedValue(new DOMException('abortado', 'AbortError')); await expect(api('/projects')).rejects.toMatchObject({ name: 'AbortError' });
  fetcher.mockResolvedValue(new Response('no json', { status: 503 })); await expect(api('/projects')).rejects.toMatchObject({ code: 'http_error', retryAfter: null });
  fetcher.mockResolvedValue(Response.json({ error: 'queue_full', message: 'Espera' }, { status: 429, headers: { 'retry-after': '2' } }));
  await expect(api('/projects')).rejects.toMatchObject({ retryAfter: 2 });
  expect(isApiError(new ApiRequestError(400, 'x', 'detalle'), 'x')).toBe(true);
  expect(isApiError(new Error())).toBe(false); expect(errorMessage(null)).toContain('Algo salió mal');
});

it('libera las URL blob al cambiar o desmontar la vista previa', async () => {
  fetcher.mockResolvedValue(new Response('imagen'));
  const create = vi.fn(() => 'blob:prueba'); const revoke = vi.fn();
  vi.stubGlobal('URL', class extends URL { static override createObjectURL = create; static override revokeObjectURL = revoke; });
  const hook = renderHook(({ url }) => useObjectUrl(url), { initialProps: { url: '/api/imagen' as string | null } });
  await waitFor(() => expect(hook.result.current).toBe('blob:prueba'));
  hook.rerender({ url: null }); expect(hook.result.current).toBeNull(); expect(revoke).toHaveBeenCalled();
  fetcher.mockRejectedValue(new Error('offline')); hook.rerender({ url: '/api/falla' });
  await act(async () => {}); expect(hook.result.current).toBeNull(); hook.unmount();
});

it('descarga con nombre UTF8, fallback ASCII y muestra errores sin filtrar detalles de red', async () => {
  const create = vi.fn(() => 'blob:descarga'); const revoke = vi.fn();
  vi.stubGlobal('URL', class extends URL { static override createObjectURL = create; static override revokeObjectURL = revoke; });
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  for (const header of ["attachment; filename*=UTF-8''tesis%20final.pdf", 'attachment; filename="ascii.pdf"', "attachment; filename*=UTF-8''%ZZ; filename=\"fallback.pdf\"", '']) {
    fetcher.mockResolvedValue(new Response('pdf', { headers: { 'content-disposition': header } }));
    download('/api/pdf'); await waitFor(() => expect(click.mock.calls.length).toBeGreaterThan(0));
    click.mockClear();
  }
  const alert = vi.spyOn(window, 'alert').mockImplementation(() => {});
  fetcher.mockRejectedValue(new Error('offline')); download('/api/pdf', 'nombre.pdf');
  await waitFor(() => expect(alert).toHaveBeenCalledWith(expect.stringContaining('No se pudo descargar')));
});
