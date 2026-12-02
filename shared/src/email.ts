/** Validación acotada y lineal de una dirección simple; no admite listas ni cabeceras de correo. */
export function isSimpleEmail(value: string): boolean {
  if (value.length === 0 || value.length > 254 || /[\s\p{Cc}<>,;]/u.test(value)) return false;
  const at = value.indexOf('@');
  if (at <= 0 || at !== value.lastIndexOf('@')) return false;
  const domain = value.slice(at + 1);
  const dot = domain.lastIndexOf('.');
  return dot > 0 && dot < domain.length - 1;
}
