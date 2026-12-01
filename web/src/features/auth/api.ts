// Sesión: quién soy (`/auth/me`), entrar, crear cuenta y salir. Entrar y crear cuenta traen la clave de
// sesión K_tx, que cifra todo lo demás (lib/session-key.ts); salir la borra en todas las pestañas.
// K_tx llega cifrada con OTP: cada intento manda un pad nuevo de un solo uso (docs/specs/cifrado.md).
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  newTxKeyPad,
  OTP_PAD_HEADER,
  unmaskTxKey,
  type AcceptPrivacyRequest,
  type AuthProvidersResponse,
  type AuthResponse,
  type LoginRequest,
  type PublicUser,
  type RegisterRequest,
  type SessionResponse,
} from '@latexweb/shared';
import { api, isApiError } from '../../lib/api';
import { clearSessionKey, recoverSessionKey, setSessionKey } from '../../lib/session-key';

export const meKey = ['me'] as const;

/**
 * Login, registro o entrega tras Google: manda un pad de un solo uso, descifra K_tx (K_tx = txKeyOtp
 * XOR pad, lo que destruye el pad) y la guarda. undefined si el server no entregó sesión (204).
 */
async function startSession(path: string, json?: unknown): Promise<SessionResponse | undefined> {
  const { pad, header } = newTxKeyPad();
  try {
    const session = await api<SessionResponse | undefined>(path, { method: 'POST', json, headers: { [OTP_PAD_HEADER]: header } });
    if (session) setSessionKey(unmaskTxKey(session.txKeyOtp, pad), session.serverTime);
    return session;
  } finally {
    pad.fill(0);
  }
}

export function useAuthProviders() {
  return useQuery({
    queryKey: ['auth', 'providers'],
    queryFn: () => api<AuthProvidersResponse>('/auth/providers'),
    staleTime: 5 * 60_000,
  });
}

export function googleLoginUrl(returnPath: string, link = false): string {
  const query = new URLSearchParams({ volver: returnPath });
  if (link) query.set('link', '1');
  return `/api/auth/google?${query}`;
}

/** El usuario de la sesión, o null si no hay sesión. */
export function useMe() {
  return useQuery({
    queryKey: meKey,
    queryFn: async (): Promise<PublicUser | null> => {
      await startSession('/auth/google/session');
      // Sin K_tx (pestaña nueva) se pide a las otras pestañas; si nadie la tiene, hay que entrar.
      if (!(await recoverSessionKey())) return null;
      try {
        return (await api<AuthResponse>('/auth/me')).user;
      } catch (error) {
        if (isApiError(error) && error.status === 401) return null;
        throw error;
      }
    },
    staleTime: 5 * 60_000,
  });
}

/** El usuario de la sesión: solo dentro de las rutas protegidas por RequireAuth. */
export function useCurrentUser(): PublicUser {
  const { data } = useMe();
  if (!data) throw new Error('useCurrentUser fuera de RequireAuth');
  return data;
}

export function useLogin() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (body: LoginRequest) => (await startSession('/auth/login', body))!,
    // Otra cuenta: nada de la caché anterior sirve.
    onSuccess: ({ user }) => {
      client.clear();
      client.setQueryData(meKey, user);
    },
  });
}

export function useRegister() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (body: RegisterRequest) => (await startSession('/auth/register', body))!,
    onSuccess: ({ user }) => {
      client.clear();
      client.setQueryData(meKey, user);
    },
  });
}

export function useLogout() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: () => api<void>('/auth/logout', { method: 'POST' }),
    onSettled: () => {
      clearSessionKey(true);
      client.clear();
      client.setQueryData(meKey, null);
    },
  });
}

export function useAcceptPrivacy() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: AcceptPrivacyRequest) => api<AuthResponse>('/auth/privacy/accept', { method: 'POST', json: body }),
    onSuccess: ({ user }) => { client.setQueryData(meKey, user); },
  });
}
