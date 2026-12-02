import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router';
import type { PropsWithChildren, ReactNode } from 'react';
import { render } from '@testing-library/react';
import { ThemeProvider } from '../src/app/theme';
import { PRIVACY_NOTICE, type ProjectFile, type ProjectSummary, type PublicUser } from '@latexweb/shared';

export const user: PublicUser = { id: 'u1', email: 'ana@example.com', name: 'Ana', createdAt: '2026-01-01T00:00:00Z', privacy: { version: PRIVACY_NOTICE.version, acceptedAt: '2026-01-01T00:00:00Z' } };
export const project: ProjectSummary = { id: 'p1', name: 'Tesis', role: 'owner', engine: 'pdflatex', mainFile: 'main.tex', createdAt: user.createdAt, updatedAt: user.createdAt };
export const files: ProjectFile[] = [{ id: 'f1', path: 'main.tex', kind: 'text', size: 100, updatedAt: user.createdAt }, { id: 'f2', path: 'capitulo/intro.tex', kind: 'text', size: 50, updatedAt: user.createdAt }, { id: 'f3', path: 'figuras/mapa.png', kind: 'binary', size: 20, updatedAt: user.createdAt }];

export const queryClient = () => new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity }, mutations: { retry: false } } });
export function queryWrapper(client = queryClient()) {
  return function Wrapper({ children }: PropsWithChildren) { return <QueryClientProvider client={client}>{children}</QueryClientProvider>; };
}
function Location() {
  const location = useLocation();
  return <output data-testid="location">{location.pathname + location.search}</output>;
}
export function renderApp(content: ReactNode, path = '/', client = queryClient()) {
  const pathname = path.split('?')[0]!;
  const route = pathname.startsWith('/proyectos/') ? '/proyectos/:id' : pathname.startsWith('/unirse/') ? '/unirse/:token' : pathname;
  return { client, ...render(<QueryClientProvider client={client}><MemoryRouter initialEntries={[path]}><ThemeProvider><Routes><Route path={route} element={content} /><Route path="*" element={null} /></Routes><Location /></ThemeProvider></MemoryRouter></QueryClientProvider>) };
}
export function renderAuthenticated(content: ReactNode, path = '/') {
  const client = queryClient(); client.setQueryData(['me'], user);
  return renderApp(content, path, client);
}
