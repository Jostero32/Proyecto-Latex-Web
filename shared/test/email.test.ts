import { expect, it } from 'vitest';
import { isSimpleEmail } from '../src/email';

it('valida correo simple y rechaza listas, controles y entradas grandes sin backtracking', () => {
  expect(isSimpleEmail('ana+tesis@example.com')).toBe(true);
  for (const value of ['sin-arroba', 'a@@b.com', 'a@b.', 'a@.com', '<a@b.com>', 'a@b.com,c@d.com', 'a@b.com\r\nBcc:c@d.com', 'a\u0000@b.com']) {
    expect(isSimpleEmail(value)).toBe(false);
  }
  expect(isSimpleEmail('a@' + 'a'.repeat(100_000))).toBe(false);
});
