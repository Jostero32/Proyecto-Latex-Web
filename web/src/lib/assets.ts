/** Solo assets con nombre y hash reconocibles reciben caché inmutable. */
export function isHashedAsset(path: string): boolean {
  if (!path.startsWith('/assets/')) return false;
  const filename = path.slice('/assets/'.length);
  if (filename.includes('/')) return false;
  const dash = filename.indexOf('-');
  return dash > 0 && /^[\w-]{8,}\.[\w.]+$/.test(filename.slice(dash + 1));
}
