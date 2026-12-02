import { expect, it } from 'vitest';
import { buildTree, baseName, fileIcon, isImage } from '../src/features/editor/tree';
import { formatBytes, formatSeconds, relativeTime, shortDate } from '../src/lib/format';
import { files } from './support';

it('agrupa carpetas compartidas y ordena carpetas antes de archivos con orden numérico', () => {
  const tree = buildTree([...files, { ...files[0]!, id: 'f4', path: 'capitulo/parte10.tex' }, { ...files[0]!, id: 'f5', path: 'capitulo/parte2.tex' }]);
  expect(tree.map((node) => node.name)).toEqual(['capitulo', 'figuras', 'main.tex']);
  const folder = tree[0]!;
  expect(folder.type === 'folder' && folder.children.map((node) => node.name)).toEqual(['intro.tex', 'parte2.tex', 'parte10.tex']);
  expect(buildTree([])).toEqual([]);
  expect(baseName('capitulo/intro.tex')).toBe('intro.tex');
  expect(baseName('main.tex')).toBe('main.tex');
  expect(['a.tex', 'a.bib', 'a.eps', 'a.pdf', 'a.txt'].map(fileIcon)).toEqual(['tex', 'bib', 'image', 'pdf', 'file']);
  expect(isImage('foto.PNG')).toBe(true);
  expect(isImage('dibujo.eps')).toBe(false);
});

it('presenta tamaños y fechas legibles sin confundir bytes, KB y MB', () => {
  expect(formatBytes(20)).toBe('20 B'); expect(formatBytes(2048)).toBe('2 KB'); expect(formatBytes(1048576)).toBe('1 MB');
  expect(formatSeconds(2500)).toContain('2,5'); expect(shortDate('2026-01-01T12:00:00Z')).toContain('2026');
  const now = Date.parse('2026-01-01T00:00:00Z');
  expect(relativeTime(new Date(now).toISOString(), now)).toBe('recién');
  for (const seconds of [60, 3600, 86400, 604800, 2592000, 31536000]) {
    expect(relativeTime(new Date(now - seconds * 1000).toISOString(), now)).not.toBe('recién');
  }
});
