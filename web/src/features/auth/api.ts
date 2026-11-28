// Sesión: quién soy (`/auth/me`), entrar, crear cuenta y salir. Entrar y crear cuenta traen la clave de
// sesión K_tx, que cifra todo lo demás (lib/session-key.ts); salir la borra en todas las pestañas.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { AuthResponse, LoginRequest, PublicUser, RegisterRequest, SessionResponse } from '@latexweb/shared';
import { api, isApiError } from '../../lib/api';
import { clearSessionKey, recoverSessionKey, setSessionKey } from '../../lib/session-key';

export const meKey = ['me'] as const;

/** El usuario de la sesión, o null si no hay sesión. */
export function useMe() {
  return useQuery({
    queryKey: meKey,
    queryFn: async (): Promise<PublicUser | null> => {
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
    mutationFn: (body: LoginRequest) => api<SessionResponse>('/auth/login', { method: 'POST', json: body }),
    // Otra cuenta: nada de la caché anterior sirve.
    onSuccess: ({ user, txKey, serverTime }) => {
      setSessionKey(txKey, serverTime);
      client.clear();
      client.setQueryData(meKey, user);
    },
  });
}

export function useRegister() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: RegisterRequest) => api<SessionResponse>('/auth/register', { method: 'POST', json: body }),
    onSuccess: ({ user, txKey, serverTime }) => {
      setSessionKey(txKey, serverTime);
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
