"use client";

/**
 * use-auth.ts — React hook для работы с Supabase Auth.
 *
 * Включает:
 *   - useAuth() — текущий пользователь + профиль + роли
 *   - useSignIn() — мутация входа
 *   - useSignUp() — мутация регистрации
 *   - useSignOut() — выход
 *   - useOAuth() — OAuth вход (Google, Яндекс, VK)
 *   - useResetPassword() — сброс пароля
 *   - useUpdatePassword() — обновление пароля
 *
 * Под капотом использует @supabase/ssr для управления cookies.
 * Подписывается на onAuthStateChange — обновляется при login/logout.
 */

import * as React from "react";
import { useRouter } from "next/navigation";
import { useMutation } from "@tanstack/react-query";
import { toast } from "sonner";
import { supabaseBrowser } from "@/lib/supabase/browser";
import type { Profile, user_role, UserWithRoles } from "@/lib/supabase/types";

async function authApiPost<T>(path: string, payload: Record<string, unknown> = {}): Promise<T> {
  const csrfResponse = await fetch("/api/csrf-token", {
    method: "GET",
    credentials: "same-origin",
    cache: "no-store",
  });
  const csrfData = await csrfResponse.json().catch(() => ({})) as { token?: string };
  if (!csrfResponse.ok || !csrfData.token) {
    throw new Error("Не удалось подготовить защищённый запрос. Обновите страницу.");
  }

  const response = await fetch(path, {
    method: "POST",
    credentials: "same-origin",
    cache: "no-store",
    headers: {
      "Content-Type": "application/json",
      "x-csrf-token": csrfData.token,
      Accept: "application/json",
    },
    body: JSON.stringify(payload),
  });
  const data = await response.json().catch(() => ({})) as Record<string, unknown>;
  if (!response.ok) {
    throw new Error(typeof data.error === "string" ? data.error : "Запрос авторизации не выполнен");
  }
  return data as T;
}

async function syncBrowserSession(): Promise<void> {
  const { data, error } = await supabaseBrowser.auth.getSession();
  if (error || !data.session) {
    throw new Error("Сервер создал сессию, но браузер не смог её прочитать. Обновите страницу.");
  }
  const { error: setError } = await supabaseBrowser.auth.setSession({
    access_token: data.session.access_token,
    refresh_token: data.session.refresh_token,
  });
  if (setError) throw setError;
}

interface AuthApiUser {
  id: string;
  email: string;
}

interface SignInResult {
  user?: AuthApiUser;
  tfaRequired?: boolean;
  tfaTempToken?: string;
}

// ==================== useAuth — текущий пользователь ====================
export function useAuth() {
  const [state, setState] = React.useState<{
    user: UserWithRoles | null;
    profile: Profile | null;
    isLoading: boolean;
  }>({ user: null, profile: null, isLoading: true });

  // Подписка на onAuthStateChange
  React.useEffect(() => {
    let isMounted = true;

    // Получить текущую сессию
    supabaseBrowser.auth.getSession().then(async ({ data: { session } }) => {
      if (!isMounted) return;
      if (!session?.user) {
        setState({ user: null, profile: null, isLoading: false });
        return;
      }

      // Загрузить профиль и роли
      const { data: profile, error: profileError } = await supabaseBrowser
        .from("profiles")
        .select("*")
        .eq("id", session.user.id)
        .single();

      const { data: roles, error: rolesError } = await supabaseBrowser
        .from("user_roles")
        .select("role, is_active")
        .eq("user_id", session.user.id)
        .eq("is_active", true);

      if (profileError || !profile || profile.is_blocked === true || Boolean(profile.deleted_at) || rolesError) {
        if (isMounted) setState({ user: null, profile: null, isLoading: false });
        return;
      }

      const user: UserWithRoles = {
        id: session.user.id,
        email: session.user.email || "",
        name: profile?.name || session.user.email?.split("@")[0] || "Пользователь",
        avatar_url: profile?.avatar_url || session.user.user_metadata?.avatar_url || null,
        roles: (roles || []).map((r) => r.role as user_role),
      };

      setState({ user, profile: profile as Profile, isLoading: false });
    });

    // Подписка на изменения сессии (login/logout/refresh)
    const { data: { subscription } } = supabaseBrowser.auth.onAuthStateChange(
      async (_event, session) => {
        if (!isMounted) return;
        if (!session?.user) {
          setState({ user: null, profile: null, isLoading: false });
          return;
        }

        const { data: profile, error: profileError } = await supabaseBrowser
          .from("profiles")
          .select("*")
          .eq("id", session.user.id)
          .single();

        const { data: roles, error: rolesError } = await supabaseBrowser
          .from("user_roles")
          .select("role, is_active")
          .eq("user_id", session.user.id)
          .eq("is_active", true);

        if (profileError || !profile || profile.is_blocked === true || Boolean(profile.deleted_at) || rolesError) {
          if (isMounted) setState({ user: null, profile: null, isLoading: false });
          return;
        }

        const user: UserWithRoles = {
          id: session.user.id,
          email: session.user.email || "",
          name: profile?.name || session.user.email?.split("@")[0] || "Пользователь",
          avatar_url: profile?.avatar_url || session.user.user_metadata?.avatar_url || null,
          roles: (roles || []).map((r) => r.role as user_role),
        };

        setState({ user, profile: profile as Profile, isLoading: false });
      }
    );

    return () => {
      isMounted = false;
      subscription.unsubscribe();
    };
  }, []);

  return state;
}

// ==================== useSignIn ====================
interface SignInInput {
  email: string;
  password: string;
}

export function useSignIn() {
  const router = useRouter();
  return useMutation({
    mutationFn: async ({ email, password }: SignInInput): Promise<SignInResult> => {
      const data = await authApiPost<SignInResult>("/api/auth/login", { email, password });
      if (data.tfaRequired) return data;
      await syncBrowserSession();
      return data;
    },
    onSuccess: (data) => {
      if (data.tfaRequired) return;
      toast.success("Добро пожаловать!", {
        description: "Вы успешно вошли в систему.",
      });
      router.refresh();
    },
    onError: (error: { message?: string }) => {
      toast.error("Ошибка входа", { description: error.message });
    },
  });
}

// ==================== useSignUp ====================
interface SignUpInput {
  email: string;
  password: string;
  name: string;
  phone: string;
  consentPd: boolean;
  consentTerms: boolean;
  consentOffer: boolean;
  consentMarketing?: boolean;
}

export function useSignUp() {
  const router = useRouter();
  return useMutation({
    mutationFn: async (input: SignUpInput) => {
      return authApiPost<{ needsConfirmation: boolean; message?: string; user?: AuthApiUser }>(
        "/api/auth/register",
        input as unknown as Record<string, unknown>
      );
    },
    onSuccess: (data, variables) => {
      toast.success("Регистрация завершена", {
        description: data.message || `Проверьте почту ${variables.email} и подтвердите адрес перед входом.`,
      });
      router.refresh();
    },
    onError: (error: { message?: string }) => {
      toast.error("Ошибка регистрации", { description: error.message });
    },
  });
}

// ==================== useMagicLink ====================
export function useMagicLink() {
  return useMutation({
    mutationFn: async (email: string) => {
      await authApiPost("/api/auth/magic-link", {
        email,
        returnTo: "/dashboard",
      });
    },
    onSuccess: (_data, email) => {
      toast.success("Письмо отправлено!", {
        description: `Магическая ссылка отправлена на ${email}. Проверьте почту.`,
      });
    },
    onError: (error: { message?: string }) => {
      toast.error("Ошибка отправки", { description: error.message });
    },
  });
}

// ==================== useVerifyTwoFactorLogin ====================
interface VerifyTwoFactorInput {
  tfaTempToken: string;
  code?: string;
  backupCode?: string;
}

export function useVerifyTwoFactorLogin() {
  const router = useRouter();
  return useMutation({
    mutationFn: async (input: VerifyTwoFactorInput) => {
      const data = await authApiPost<{ accessToken: string }>("/api/auth/2fa/login-verify", { ...input });
      await syncBrowserSession();
      return data;
    },
    onSuccess: () => {
      toast.success("Добро пожаловать!", {
        description: "Второй фактор подтверждён.",
      });
      router.refresh();
    },
    onError: (error: { message?: string }) => {
      toast.error("Не удалось подтвердить вход", { description: error.message });
    },
  });
}

// ==================== useSignOut ====================
export function useSignOut() {
  const router = useRouter();
  return useMutation({
    mutationFn: async () => {
      await authApiPost("/api/auth/logout");
      // Сервер уже отозвал GoTrue session_id и очистил SSR-cookie.
      // Локальный signOut синхронизирует состояние SDK и уведомляет подписчиков.
      const { error } = await supabaseBrowser.auth.signOut({ scope: "local" });
      if (error) console.warn("[useSignOut] local SDK cleanup failed:", error.message);
    },
    onSuccess: () => {
      toast.success("Вы вышли из системы");
      router.push("/");
      router.refresh();
    },
    onError: (error: { message?: string }) => {
      toast.error("Ошибка выхода", { description: error.message });
    },
  });
}

// ==================== useOAuth (Google/Яндекс/VK) ====================
type OAuthProvider = "google" | "yandex" | "vk";

interface OAuthInput {
  provider: OAuthProvider;
  consentPd?: boolean;
  consentTerms?: boolean;
  consentOffer?: boolean;
}

export function useOAuth() {
  return useMutation({
    mutationFn: async ({ provider, consentPd = false, consentTerms = false, consentOffer = false }: OAuthInput) => {
      // Conditera uses its own server-side OAuth adapters for Yandex, VK ID
      // and Google. Supabase GoTrue does not expose all three providers with
      // the same contract; passing "yandex"/"vk" to signInWithOAuth is invalid.
      const checkResponse = await fetch(`/api/auth/oauth/${provider}?mode=check`, {
        method: "GET",
        cache: "no-store",
        credentials: "same-origin",
        headers: { Accept: "application/json" },
      });
      const check = (await checkResponse.json()) as {
        configured?: boolean;
        error?: string;
      };
      if (!checkResponse.ok || !check.configured) {
        throw new Error(check.error || `Вход через ${provider} пока не настроен`);
      }

      // The server endpoint creates the state/PKCE cookies and redirects to
      // the selected identity provider. Navigation is intentionally full-page.
      const queryReturnTo = new URLSearchParams(window.location.search).get("returnTo");
      const currentPath = window.location.pathname + window.location.search;
      const fallbackReturnTo =
        window.location.pathname === "/login" ||
        window.location.pathname === "/register" ||
        window.location.pathname === "/auth/login"
          ? "/dashboard"
          : currentPath;
      const candidate = queryReturnTo || fallbackReturnTo;
      const returnTo =
        candidate.startsWith("/") &&
        !candidate.startsWith("//") &&
        !candidate.includes("\\") &&
        !/[\r\n]/.test(candidate)
          ? candidate
          : "/dashboard";
      const startUrl = new URL("/api/auth/oauth/" + provider, window.location.origin);
      startUrl.searchParams.set("returnTo", returnTo);
      if (consentPd) startUrl.searchParams.set("consentPd", "1");
      if (consentTerms) startUrl.searchParams.set("consentTerms", "1");
      if (consentOffer) startUrl.searchParams.set("consentOffer", "1");
      window.location.assign(startUrl.toString());
      return { provider };
    },
    onError: (error: { message?: string }) => {
      toast.error("Ошибка OAuth", { description: error.message });
    },
  });
}

// ==================== useResetPassword ====================
export function useResetPassword() {
  return useMutation({
    mutationFn: async (email: string) => {
      await authApiPost("/api/auth/password/reset", { email });
    },
    onSuccess: (_data, email) => {
      toast.success("Письмо отправлено", {
        description: `Инструкции по сбросу пароля отправлены на ${email}`,
      });
    },
    onError: (error: { message?: string }) => {
      toast.error("Ошибка сброса пароля", { description: error.message });
    },
  });
}

// ==================== useUpdatePassword ====================
export function useUpdatePassword() {
  const router = useRouter();
  return useMutation({
    mutationFn: async ({ newPassword }: { newPassword: string }) => {
      await authApiPost("/api/auth/password/update", { newPassword });
    },
    onSuccess: () => {
      toast.success("Пароль изменён", {
        description: "Новый пароль сохранён.",
      });
      router.refresh();
    },
    onError: (error: { message?: string }) => {
      toast.error("Ошибка смены пароля", { description: error.message });
    },
  });
}

// ==================== useUpdateProfile ====================
interface UpdateProfileInput {
  name?: string;
  phone?: string;
  bio?: string;
  avatar_url?: string;
  city?: string;
}

export function useUpdateProfile() {
  return useMutation({
    mutationFn: async (input: UpdateProfileInput) => {
      const { data: { user } } = await supabaseBrowser.auth.getUser();
      if (!user) throw new Error("Не авторизован");

      const { data, error } = await supabaseBrowser
        .from("profiles")
        .update(input)
        .eq("id", user.id)
        .select()
        .single();

      if (error) throw error;
      return data;
    },
    onSuccess: () => {
      toast.success("Профиль обновлён");
    },
    onError: (error: { message?: string }) => {
      toast.error("Ошибка обновления профиля", { description: error.message });
    },
  });
}

// ==================== useUploadAvatar (через Supabase Storage) ====================
export function useUploadAvatar() {
  return useMutation({
    mutationFn: async (file: File): Promise<string> => {
      const { data: { user } } = await supabaseBrowser.auth.getUser();
      if (!user) throw new Error("Не авторизован");

      // Уникальное имя файла
      const fileExt = file.name.split(".").pop();
      const fileName = `${user.id}-${Date.now()}.${fileExt}`;
      const filePath = `avatars/${fileName}`;

      // Загрузить в bucket "avatars"
      const { error: uploadError } = await supabaseBrowser.storage
        .from("avatars")
        .upload(filePath, file, {
          cacheControl: "3600",
          upsert: false,
        });

      if (uploadError) throw uploadError;

      // Получить публичный URL
      const { data: { publicUrl } } = supabaseBrowser.storage
        .from("avatars")
        .getPublicUrl(filePath);

      // Обновить profile.avatar_url
      await supabaseBrowser
        .from("profiles")
        .update({ avatar_url: publicUrl })
        .eq("id", user.id);

      return publicUrl;
    },
    onSuccess: () => {
      toast.success("Аватар загружен");
    },
    onError: (error: { message?: string }) => {
      toast.error("Ошибка загрузки аватара", { description: error.message });
    },
  });
}
