/**
 * use-marketplace.ts — TanStack Query hooks для маркетплейса.
 *
 * Query hooks (чтение):
 *   - useCategories() — список 28 категорий
 *   - useProducts(filters) — каталог с фильтрами
 *   - useProduct(id) — карточка товара
 *   - useProductReviews(id) — отзывы
 *   - useFavorites() — избранное пользователя
 *   - useCart() — корзина (текущий пользователь)
 *   - useOrders() — заказы пользователя
 *   - useOrder(id) — детали заказа
 *   - useSearchProducts(query) — поиск через Postgres FTS
 *
 * Mutation hooks (изменение):
 *   - useAddToCart() — добавить товар в корзину
 *   - useRemoveFromCart() — удалить товар из корзины
 *   - useUpdateCartQuantity() — изменить количество
 *   - useClearCart() — очистить корзину
 *   - useCreateOrder() — оформить заказ
 *   - useCreatePayment() — создать платёж Yookassa
 *   - useToggleFavorite() — добавить/убрать из избранного
 *   - useCreateReview() — оставить отзыв
 *   - useUpdateOrderStatus() — сменить статус заказа
 */

import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { supabaseBrowser } from "@/lib/supabase/browser";
import { useAppStore } from "@/lib/store"; // ZV33-4 §B10: pendingNegotiationId для checkout-binding
import {
  beginCheckoutIdempotencyAttempt,
  resolveCheckoutIdempotencyAttempt,
} from "@/lib/checkout-idempotency";
import type {
  Product as StoreProduct,
  ProductCategory,
  ProductMediaItem,
  ProductSliceItem,
  Review,
} from "@/lib/types";

// ==================== Types ====================
export interface Category {
  id: string;
  slug: string;
  name: string;
  icon: string | null;
  description: string | null;
  group_name: string;
  link: string | null;
  sort_order: number;
}

export interface Product {
  id: string;
  confectioner_id: string;
  category_id: string | null;
  slug: string;
  title: string;
  description: string | null;
  long_description: string | null;
  price: number;
  old_price: number | null;
  weight_grams: number | null;
  servings: number | null;
  tags: string[] | null;
  dietary_features: string[] | null;
  status: string;
  is_featured: boolean;
  views_count: number;
  sales_count: number;
  rating_average: number;
  reviews_count: number;
  published_at: string | null;
  created_at: string;
  updated_at: string;
  // Joined relations
  category?: Category;
  images?: ProductImage[];
  confectioner?: {
    id: string;
    name: string | null;
    avatar_url: string | null;
  };
}

export interface ProductImage {
  id: string;
  product_id: string;
  url: string;
  alt_text: string | null;
  sort_order: number;
  is_primary: boolean;
}

export interface CartItem {
  id: string;
  user_id: string | null;
  session_id: string | null;
  product_id: string;
  quantity: number;
  selected_attributes: Record<string, string> | null;
  notes: string | null;
  created_at: string;
  updated_at: string;
  // Joined
  product?: Product;
}

export interface Order {
  id: string;
  number: string;
  user_id: string;
  confectioner_id: string | null;
  subtotal: number;
  delivery_cost: number;
  discount: number;
  total: number;
  status: string;
  type: string;
  delivery_address: string | null;
  delivery_city: string | null;
  delivery_date: string | null;
  delivery_type: string;
  notes: string | null;
  metadata: Record<string, unknown> | null;
  paid_at: string | null;
  shipped_at: string | null;
  delivered_at: string | null;
  completed_at: string | null;
  cancelled_at: string | null;
  created_at: string;
  // Joined
  items?: OrderItem[];
  payment?: Payment;
}

export interface OrderItem {
  id: string;
  order_id: string;
  product_id: string | null;
  product_title: string;
  product_image: string | null;
  unit_price: number;
  quantity: number;
  total: number;
}

export interface Payment {
  id: string;
  order_id: string;
  yookassa_payment_id: string | null;
  amount: number;
  currency: string;
  status: string;
  method: string;
  metadata: Record<string, unknown> | null;
  created_at: string;
}

export interface ProductFilters {
  categorySlug?: string;
  minPrice?: number;
  maxPrice?: number;
  dietary?: string[];
  tags?: string[];
  sort?: "newest" | "price_asc" | "price_desc" | "rating" | "popular";
  limit?: number;
  offset?: number;
}

// ==================== Query hooks ====================

/** Список 28 категорий */
export function useCategories() {
  return useQuery<Category[]>({
    queryKey: ["categories"],
    queryFn: async () => {
      const { data, error } = await supabaseBrowser
        .from("product_categories")
        .select("*")
        .eq("is_active", true)
        .order("sort_order");

      if (error) throw new Error(error.message);
      return data as Category[];
    },
    staleTime: 10 * 60 * 1000, // 10 минут (категории меняются редко)
  });
}

/** Каталог товаров с фильтрами */
export function useProducts(filters: ProductFilters = {}) {
  return useQuery<Product[]>({
    queryKey: ["products", filters],
    queryFn: async () => {
      let query = supabaseBrowser
        .from("products")
        .select(`
          *,
          category:product_categories(*),
          images:product_images(*)
        `)
        .eq("status", "published")
        .is("deleted_at", null);

      // Фильтр по категории
      if (filters.categorySlug) {
        const { data: cat } = await supabaseBrowser
          .from("product_categories")
          .select("id")
          .eq("slug", filters.categorySlug)
          .single();
        if (cat) query = query.eq("category_id", cat.id);
      }

      // Фильтр по цене
      if (filters.minPrice !== undefined) {
        query = query.gte("price", filters.minPrice);
      }
      if (filters.maxPrice !== undefined) {
        query = query.lte("price", filters.maxPrice);
      }

      // Фильтр по dietary features (PostgreSQL array contains)
      if (filters.dietary && filters.dietary.length > 0) {
        query = query.contains("dietary_features", filters.dietary);
      }

      // Фильтр по tags
      if (filters.tags && filters.tags.length > 0) {
        query = query.contains("tags", filters.tags);
      }

      // Сортировка
      switch (filters.sort) {
        case "price_asc":
          query = query.order("price", { ascending: true });
          break;
        case "price_desc":
          query = query.order("price", { ascending: false });
          break;
        case "rating":
          query = query.order("rating_average", { ascending: false });
          break;
        case "popular":
          query = query.order("sales_count", { ascending: false });
          break;
        case "newest":
        default:
          query = query.order("published_at", { ascending: false, nullsFirst: false });
      }

      // Пагинация
      const limit = filters.limit || 24;
      const offset = filters.offset || 0;
      query = query.range(offset, offset + limit - 1);

      const { data, error } = await query;
      if (error) throw new Error(error.message);
      return (data || []) as unknown as Product[];
    },
    staleTime: 60 * 1000, // 1 минута
  });
}

/** Карточка товара */
export function useProduct(slug: string) {
  return useQuery<Product>({
    queryKey: ["product", slug],
    queryFn: async () => {
      const { data, error } = await supabaseBrowser
        .from("products")
        .select(`
          *,
          category:product_categories(*),
          images:product_images(*),
          attributes:product_attributes(*)
        `)
        .eq("slug", slug)
        .eq("status", "published")
        .is("deleted_at", null)
        .single();

      if (error) throw new Error(error.message);
      return data as Product;
    },
    enabled: Boolean(slug),
    staleTime: 5 * 60 * 1000, // 5 минут
  });
}

/** Поиск через Postgres FTS */
export function useSearchProducts(query: string, limit = 20) {
  return useQuery<Product[]>({
    queryKey: ["products", "search", query],
    queryFn: async () => {
      const { data, error } = await supabaseBrowser
        .rpc("search_products", {
          search_query: query,
          result_limit: limit,
        });

      if (error) throw new Error(error.message);
      return (data || []) as Product[];
    },
    enabled: Boolean(query && query.length > 2),
    staleTime: 30 * 1000,
  });
}

/** Отзывы на товар */
export function useProductReviews(productId: string) {
  return useQuery({
    queryKey: ["product-reviews", productId],
    queryFn: async () => {
      const { data, error } = await supabaseBrowser
        .from("product_reviews")
        .select("*")
        .eq("product_id", productId)
        .eq("status", "approved")
        .order("helpful_count", { ascending: false });

      if (error) throw new Error(error.message);
      return data;
    },
    enabled: Boolean(productId),
    staleTime: 60 * 1000,
  });
}

/** Избранное текущего пользователя */
export function useFavorites() {
  return useQuery({
    queryKey: ["favorites"],
    queryFn: async () => {
      const { data: { user } } = await supabaseBrowser.auth.getUser();
      if (!user) return [];

      const { data, error } = await supabaseBrowser
        .from("product_favorites")
        .select(`
          *,
          product:products(*)
        `)
        .eq("user_id", user.id);

      if (error) throw new Error(error.message);
      return data || [];
    },
    staleTime: 30 * 1000,
  });
}

/** Корзина текущего пользователя */
export function useCart() {
  return useQuery<CartItem[]>({
    queryKey: ["cart"],
    queryFn: async () => {
      const { data: { user } } = await supabaseBrowser.auth.getUser();
      if (!user) return [];

      const { data, error } = await supabaseBrowser
        .from("cart_items")
        .select(`
          *,
          product:products(
            *,
            images:product_images(*)
          )
        `)
        .eq("user_id", user.id)
        .order("created_at", { ascending: false });

      if (error) throw new Error(error.message);
      return (data || []) as CartItem[];
    },
    staleTime: 30 * 1000,
  });
}

/** Заказы текущего пользователя */
export function useOrders() {
  return useQuery<Order[]>({
    queryKey: ["orders"],
    queryFn: async () => {
      const { data: { user } } = await supabaseBrowser.auth.getUser();
      if (!user) return [];

      const { data, error } = await supabaseBrowser
        .from("orders")
        .select(`
          *,
          items:order_items(*),
          payment:payments(*)
        `)
        .eq("user_id", user.id)
        .order("created_at", { ascending: false });

      if (error) throw new Error(error.message);
      return (data || []) as Order[];
    },
    staleTime: 30 * 1000,
  });
}

/** Детали конкретного заказа */
export function useOrder(orderId: string) {
  return useQuery<Order>({
    queryKey: ["order", orderId],
    queryFn: async () => {
      const { data, error } = await supabaseBrowser
        .from("orders")
        .select(`
          *,
          items:order_items(*),
          payment:payments(*),
          delivery:deliveries(*)
        `)
        .eq("id", orderId)
        .single();

      if (error) throw new Error(error.message);
      return data as Order;
    },
    enabled: Boolean(orderId),
  });
}

// ==================== Mutation hooks ====================

/** Добавить в корзину */
export function useAddToCart() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({
      productId,
      quantity = 1,
      selectedAttributes,
      notes,
    }: {
      productId: string;
      quantity?: number;
      selectedAttributes?: Record<string, string>;
      notes?: string;
    }) => {
      const { data: { user } } = await supabaseBrowser.auth.getUser();
      if (!user) throw new Error("Не авторизован");

      const { data, error } = await supabaseBrowser
        .from("cart_items")
        .insert({
          user_id: user.id,
          product_id: productId,
          quantity,
          selected_attributes: selectedAttributes,
          notes,
        })
        .select()
        .single();

      if (error) throw new Error(error.message);
      return data;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["cart"] });
      toast.success("Добавлено в корзину");
    },
    onError: (error: Error) => {
      toast.error("Ошибка добавления в корзину", { description: error.message });
    },
  });
}

/** Удалить из корзины */
export function useRemoveFromCart() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (cartItemId: string) => {
      const { error } = await supabaseBrowser
        .from("cart_items")
        .delete()
        .eq("id", cartItemId);
      if (error) throw new Error(error.message);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["cart"] });
      toast.success("Удалено из корзины");
    },
    onError: (error: Error) => {
      toast.error("Ошибка удаления", { description: error.message });
    },
  });
}

/** Изменить количество в корзине */
export function useUpdateCartQuantity() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ cartItemId, quantity }: { cartItemId: string; quantity: number }) => {
      if (quantity < 1) throw new Error("Количество должно быть > 0");

      const { error } = await supabaseBrowser
        .from("cart_items")
        .update({ quantity })
        .eq("id", cartItemId);

      if (error) throw new Error(error.message);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["cart"] });
    },
    onError: (error: Error) => {
      toast.error("Ошибка обновления", { description: error.message });
    },
  });
}

/** Очистить корзину */
export function useClearCart() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async () => {
      const { data: { user } } = await supabaseBrowser.auth.getUser();
      if (!user) throw new Error("Не авторизован");

      const { error } = await supabaseBrowser
        .from("cart_items")
        .delete()
        .eq("user_id", user.id);

      if (error) throw new Error(error.message);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["cart"] });
      toast.success("Корзина очищена");
    },
  });
}

/** Добавить/убрать из избранного */
export function useToggleFavorite() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (productId: string) => {
      const { data: { user } } = await supabaseBrowser.auth.getUser();
      if (!user) throw new Error("Не авторизован");

      // Проверяем, есть ли уже в избранном
      const { data: existing } = await supabaseBrowser
        .from("product_favorites")
        .select("id")
        .eq("user_id", user.id)
        .eq("product_id", productId)
        .single();

      if (existing) {
        // Удалить
        const { error } = await supabaseBrowser
          .from("product_favorites")
          .delete()
          .eq("id", existing.id);
        if (error) throw new Error(error.message);
        return { action: "removed" as const };
      } else {
        // Добавить
        const { error } = await supabaseBrowser
          .from("product_favorites")
          .insert({ user_id: user.id, product_id: productId });
        if (error) throw new Error(error.message);
        return { action: "added" as const };
      }
    },
    onSuccess: (result) => {
      queryClient.invalidateQueries({ queryKey: ["favorites"] });
      toast.success(
        result.action === "added" ? "Добавлено в избранное" : "Убрано из избранного"
      );
    },
    onError: (error: Error) => {
      toast.error("Ошибка", { description: error.message });
    },
  });
}

/** Создать заказ (через POST /api/checkout) */
export function useCreateOrder() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({
      cartItems,
      deliveryAddress,
      deliveryCity,
      deliveryDate,
      deliveryType = "delivery",
      notes,
    }: CreateOrderInput) => {
      // U-07 fix: стабильный Idempotency-Key на ЛОГИЧЕСКУЮ отправку — ключ
      // привязан к сигнатуре тела: повтор mutate с тем же телом при неизвестном
      // исходе (сеть/5xx) шлёт ТОТ ЖЕ ключ → сервер вернёт replay того же
      // заказа; после известного исхода (2xx/4xx) — новый ключ (без ложного
      // replay повторного заказа). Раньше ключ не отправлялся вовсе — каждый
      // resubmit создавал дубликат (U-07).
      const payload = {
        cartItems,
        deliveryAddress,
        deliveryCity,
        deliveryDate,
        deliveryType,
        notes,
        // ZV33-4 §B10: привязка индивидуального предложения из store (ставится
        // «Перейти к оформлению заказа»); цена в теле НЕ передаётся — сервер
        // подменит её из negotiations.quoted_price.
        negotiationId: useAppStore.getState().pendingNegotiationId || undefined,
      };
      const idemAttempt = beginCheckoutIdempotencyAttempt(payload);
      let response: Response;
      try {
        response = await fetch("/api/checkout", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": idemAttempt.key,
          },
          body: JSON.stringify(payload),
        });
      } catch (e) {
        // Сеть/таймаут: исход неизвестен — ключ сохраняется для replay-ретрая.
        resolveCheckoutIdempotencyAttempt(idemAttempt.key, "unknown");
        throw e;
      }
      if (response.ok) {
        resolveCheckoutIdempotencyAttempt(idemAttempt.key, "success");
        // ZV33-4 §B10: привязка отработала — чистим store.
        useAppStore.getState().setPendingNegotiationId(null);
      } else if (response.status >= 400 && response.status < 500) {
        // Сервер отверг запрос до создания заказа — следующая отправка новая.
        resolveCheckoutIdempotencyAttempt(idemAttempt.key, "rejected");
        // ZV33-4 §B10: чистим привязку и на 4xx (в т.ч. BINDING_ITEM_AMBIGUOUS),
        // чтобы обычный заказ не нёс её дальше.
        useAppStore.getState().setPendingNegotiationId(null);
      } else {
        // Неизвестный исход: ключ И привязка живут до replay.
        resolveCheckoutIdempotencyAttempt(idemAttempt.key, "unknown");
      }

      if (!response.ok) {
        const error = await response.json().catch(() => ({}));
        throw new Error(error.error || `HTTP ${response.status}`);
      }

      return response.json() as Promise<{ orderId: string; orderNumber: string; total: number; settlement: { method: string; status: string; amount: number; currency: string; note: string } }>;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["cart"] });
      queryClient.invalidateQueries({ queryKey: ["orders"] });
      toast.success("Заказ создан");
    },
    onError: (error: Error) => {
      toast.error("Ошибка оформления заказа", { description: error.message });
    },
  });
}

/**
 * Входные данные для создания заказа (используется в useCreateOrder и тестах).
 * Соответствует телу запроса POST /api/checkout.
 */
export interface CreateOrderInput {
  cartItems: Array<{
    id: string;
    product_id: string;
    quantity: number;
    selected_attributes?: Record<string, string>;
  }>;
  deliveryAddress: string;
  deliveryCity: string;
  deliveryDate?: string;
  deliveryType?: "delivery" | "pickup";
  notes?: string;
}

/** Создать отзыв */
export function useCreateReview() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({
      productId,
      rating,
      text,
      pros,
      cons,
    }: {
      productId: string;
      rating: number;
      text?: string;
      pros?: string;
      cons?: string;
    }) => {
      const { data: { user } } = await supabaseBrowser.auth.getUser();
      if (!user) throw new Error("Не авторизован");

      const { data, error } = await supabaseBrowser
        .from("product_reviews")
        .insert({
          product_id: productId,
          user_id: user.id,
          rating,
          text,
          pros,
          cons,
          status: "pending",
        })
        .select()
        .single();

      if (error) throw new Error(error.message);
      return data;
    },
    onSuccess: (_data, variables) => {
      queryClient.invalidateQueries({ queryKey: ["product-reviews", variables.productId] });
      toast.success("Отзыв отправлен на модерацию");
    },
    onError: (error: Error) => {
      toast.error("Ошибка отправки отзыва", { description: error.message });
    },
  });
}

/** Обновить статус заказа (для кондитера/курьера/админа) */
export function useUpdateOrderStatus() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({
      orderId,
      status,
    }: {
      orderId: string;
      status: string;
    }) => {
      const response = await fetch(`/api/orders/${orderId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status }),
      });

      if (!response.ok) {
        const error = await response.json().catch(() => ({}));
        throw new Error(error.error || `HTTP ${response.status}`);
      }

      return response.json();
    },
    onSuccess: (_data, variables) => {
      queryClient.invalidateQueries({ queryKey: ["orders"] });
      queryClient.invalidateQueries({ queryKey: ["order", variables.orderId] });
      toast.success(`Заказ: статус → ${variables.status}`);
    },
    onError: (error: Error) => {
      toast.error("Ошибка обновления статуса", { description: error.message });
    },
  });
}

// ==================== Confectioners (public) ====================

/** Публичный профиль кондитера (минимум полей для витрины). */
export interface ConfectionerPublic {
  id: string;
  userId: string;
  businessName: string;
  slug: string;
  description: string;
  avatar: string;
  cover: string | null;
  city: string;
  location: unknown;
  rating: number;
  reviewsCount: number;
  ordersCount: number;
  verified: boolean;
  verificationStatus: string;
  trustLevel: string;
  tariff: string;
  specialization: string[];
  portfolioImages: string[];
  followersCount: number;
  responseTime: string;
  joinedAt: string;
  selfPickup: boolean;
  deliveryOptions: string[];
  ecoBadges: string[];
}

export interface ConfectionersQuery {
  city?: string;
  sort?: "rating" | "orders" | "followers";
  limit?: number;
}

/**
 * useConfectioners — список верифицированных кондитеров (через публичный API).
 *
 * Запрос идёт на GET /api/confectioners (server-side), который через supabaseAdmin
 * тянет из public.confectioners (migration 0017, camelCase) с RLS-aware политикой.
 * Если БД пуста или Supabase не поднят — клиентский store сохраняет MOCK_CONFECTIONERS.
 *
 * staleTime: 60 секунд (для живой бегущей строки — авто-обновление при регистрации
 * новых кондитеров через минуту).
 */
export function useConfectioners(opts: ConfectionersQuery = {}) {
  const selectedCity = useAppStore((state) => state.userCity);
  const city = opts.city?.trim() || selectedCity?.trim() || undefined;
  return useQuery<ConfectionerPublic[]>({
    queryKey: ["confectioners", { ...opts, city }],
    queryFn: async () => {
      const params = new URLSearchParams();
      if (city) params.set("city", city);
      if (opts.sort) params.set("sort", opts.sort);
      if (opts.limit) params.set("limit", String(opts.limit));
      params.set("verified_only", "true");

      const res = await fetch(`/api/confectioners?${params.toString()}`, {
        // Next.js 16: тег для ревалидации по cron при регистрации нового кондитера
        next: { tags: ["confectioners", "marquee"], revalidate: 60 },
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const json = (await res.json()) as { confectioners?: ConfectionerPublic[] };
      return json.confectioners ?? [];
    },
    staleTime: 60 * 1000, // 1 минута — баланс свежести и нагрузки
    refetchOnWindowFocus: false,
    retry: 1, // не спамим запросами если БД недоступна
  });
}

/* ------------------------------------------------------------------ *
 * useLiveProducts — витрина магазина на live-данных                   *
 * ------------------------------------------------------------------ */

// export: контракт ответа /api/products(/…/[id]) — используется регрессионными
// тестами fillings (U-06) и типизацией клиентов витрины
export interface ApiProduct {
  id: string;
  title: string;
  slug: string;
  description: string | null;
  short_description?: string | null;
  long_description?: string | null;
  price: number; // рубли (seed 2400 = 2400 ₽; checkout/orders тоже считают в рублях)
  old_price: number | null;
  weight_grams: number | null;
  servings: number | null;
  tags: string[] | null;
  rating_average: number | null;
  reviews_count: number | null;
  is_featured: boolean | null;
  images: string[];
  // Карточка товара (миграция 0052). numeric(6,2) из pg может приходить строкой
  // ("25.50") — маппер приводит к number.
  diameter_cm?: number | string | null;
  height_cm?: number | string | null;
  size_text?: string | null;
  shape?: string | null;
  product_type?: string | null;
  filling_description?: string | null;
  layers_count?: number | null;
  composition?: StoreProduct["composition"] | null;
  recipe_id?: string | null;
  min_order_qty?: number | null;
  custom_order_available?: boolean | null;
  is_available?: boolean | null;
  production_time_hours?: number | null;
  dietary_features?: string[] | null;
  // products.fillings (миграция 0043, jsonb) — источник гейта секции
  // «Срезы торта по начинкам» (ProductPage → ProductSliceGallery) и
  // селекторов кастомизации. Раньше не выбиралась API и не маппилась →
  // StoreProduct.fillings был undefined для всех DB-товаров (U-06).
  fillings?: { name: string; priceModifier?: number }[] | null;
  category_slug?: string | null;
  media?: ProductMediaItem[];
  // PR-2C (additive): effective_from покрывающей now строки истории цен;
  // null на legacy-фолбэке (version_id NULL)
  priceEffectiveFrom?: string | null;
  slices?: ProductSliceItem[] | null;

  confectioner: { id: string; businessName: string; avatar: string; verified: boolean; city: string } | null;
}

/**
 * Русская плюрализация: pluralRu(1, "день", "дня", "дней") → "день".
 */
function pluralRu(n: number, one: string, few: string, many: string): string {
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return one;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return few;
  return many;
}

/**
 * production_time_hours (0052, часы) → человекочитаемый срок.
 * 12 → "12 ч", 24 → "1 день", 28 → "1 дн 4 ч", 72 → "3 дня".
 * null/0/отрицательные → undefined (показываем только реальные данные).
 */
function formatPrepTime(hours: unknown): string | undefined {
  const h = typeof hours === "string" ? Number(hours) : hours;
  if (typeof h !== "number" || !Number.isFinite(h) || h <= 0) return undefined;
  const total = Math.round(h);
  if (total < 24) return `${total} ч`;
  const days = Math.floor(total / 24);
  const rem = total % 24;
  if (rem === 0) return `${days} ${pluralRu(days, "день", "дня", "дней")}`;
  return `${days} дн ${rem} ч`;
}

/** Валидные slug категорий (ProductCategory) — для category_slug из БД. */
const PRODUCT_CATEGORY_SLUGS = new Set([
  "cakes", "cupcakes", "pastries", "cookies", "chocolate", "macarons", "bento",
  "desserts", "zephyr_bouquets", "pies", "patties", "rolls", "healthy",
  "pastila", "oriental_sweets", "candies", "marmalade", "lollipops",
  "gingerbread", "realistic_cakes",
]);

function guessCategory(title: string, tags: string[] | null): ProductCategory {
  const hay = `${title} ${(tags || []).join(" ")}`.toLowerCase();
  if (hay.includes("капкейк")) return "cupcakes";
  if (hay.includes("макарун")) return "macarons";
  if (hay.includes("шоколад")) return "chocolate";
  if (hay.includes("печень")) return "cookies";
  if (hay.includes("бенто")) return "bento";
  if (hay.includes("эклер") || hay.includes("пирожн") || hay.includes("профитрол")) return "pastries";
  if (hay.includes("зефир") || hay.includes("десерт") || hay.includes("мусс")) return "desserts";
  return "cakes";
}

export function mapApiProductToProduct(p: ApiProduct): StoreProduct {
  return {
    id: p.id,
    title: p.title,
    slug: p.slug,
    description: p.description || "",
    // price в БД — РУБЛИ (seed_vitrine: 690 ₽ пастила, 18500 ₽ свадебный торт;
    // /api/checkout и заказы тоже в рублях). Раньше делили на 100 как
    // «копейки» — витрина показывала 7 ₽ вместо 690 ₽.
    price: Math.round(p.price),
    oldPrice: p.old_price ? Math.round(p.old_price) : undefined,
    // P2: настоящая категория из БД (product_categories.slug) — раньше
    // угадывалась по title/tags («Пастила» попадала в cakes)
    category:
      p.category_slug && PRODUCT_CATEGORY_SLUGS.has(p.category_slug)
        ? (p.category_slug as ProductCategory)
        : guessCategory(p.title, p.tags),
    images: p.images || [],
    confectionerId: p.confectioner?.id || "",
    confectionerName: p.confectioner?.businessName || undefined,
    confectionerAvatar: p.confectioner?.avatar || undefined,
    rating: Number(p.rating_average ?? 0),
    reviewsCount: p.reviews_count ?? 0,
    servings: p.servings ?? undefined,
    weight: p.weight_grams ? `${p.weight_grams} г` : undefined,
    // prepTime — из production_time_hours (0052): часы → "12 ч / 1 день / 1 дн 4 ч".
    // Раньше ставили undefined с пометкой «в БД нет» — поле теперь приходит
    // из select, а в БД есть колонка production_time_hours.
    prepTime: formatPrepTime(p.production_time_hours),
    // pay4: бейджи — только по реальным данным; синтетические
    // isPopular (reviews>0) и порог isHit от reviews>=20 убраны
    isHit: Boolean(p.is_featured),
    isPopular: false,
    tags: p.tags || [],
    // ==== Карточка товара (миграция 0052): snake → camel ====
    shortDescription: p.short_description ?? undefined,
    diameterCm: p.diameter_cm != null ? Number(p.diameter_cm) : null,
    heightCm: p.height_cm != null ? Number(p.height_cm) : null,
    sizeText: p.size_text ?? null,
    shape: p.shape ?? null,
    productType: p.product_type ?? null,
    fillingDescription: p.filling_description ?? null,
    layersCount: p.layers_count ?? null,
    // composition — нормализуем: БД-дефолт '{}' не должен ломать клиентов
    composition:
      p.composition && typeof p.composition === "object"
        ? {
            ...p.composition,
            ingredients: Array.isArray(p.composition.ingredients)
              ? p.composition.ingredients
              : [],
            allergens: Array.isArray(p.composition.allergens)
              ? p.composition.allergens
              : [],
          }
        : undefined,
    recipeId: p.recipe_id ?? null,
    minOrderQty: p.min_order_qty ?? undefined,
    customOrderAvailable: p.custom_order_available ?? undefined,
    // is_available (0052): НЕ NULL DEFAULT true в БД; при отсутствии поля в
    // ответе (старые клиенты/мок) считаем доступным
    isAvailable: p.is_available ?? true,
    productionTimeHours: p.production_time_hours ?? null,
    // P2.1: dietary_features («содержит орехи», «без сахара»…) — данные для
    // фильтра ограничений; раньше не доезжали до витрины
    dietaryFeatures: p.dietary_features ?? [],
    // fillings (jsonb, миграция 0043): гейт «Срезы торта по начинкам»
    // (product-page.tsx) и селекторы кастомизации читают product.fillings —
    // без маппинга секция была мёртвой для DB-товаров (U-06).
    // Нормализация по конвенции этого маппера (tags/dietaryFeatures): всегда
    // массив — [] при отсутствии/пустом jsonb; записи без строкового name
    // отбрасываются, priceModifier приводится к number (default 0).
    fillings: Array.isArray(p.fillings)
      ? p.fillings
          .filter(
            (f): f is { name: string; priceModifier?: number } =>
              Boolean(f) && typeof (f as { name?: unknown } | null)?.name === "string"
          )
          .map((f) => {
            const pm = Number(f.priceModifier);
            return {
              name: f.name,
              priceModifier: Number.isFinite(pm) ? pm : 0,
            };
          })
      : [],
    // media приходит из API уже в camelCase (ProductMediaItem[])
    media: Array.isArray(p.media) ? p.media : undefined,
    // PR-2C (additive): дата вступления текущей цены; на legacy-фолбэке null
    priceEffectiveFrom: p.priceEffectiveFrom ?? null,
    // ProductCard получает только реальные записи product_slices из API.
    slices: Array.isArray(p.slices) ? p.slices : [],

  };
}

/**
 * useLiveProducts — опубликованные товары из БД (через публичный /api/products).
 * Пустой список = в БД нет товаров (витрина остаётся на mock-fallback).
 */
export function useLiveProducts(limit = 60) {
  // Город — часть ключа кэша: смена города должна немедленно переключать
  // витрину, а не показывать товары предыдущего города до истечения staleTime.
  const selectedCity = useAppStore((state) => state.userCity);
  return useQuery<StoreProduct[]>({
    queryKey: ["live-products", limit, selectedCity || "all"],
    queryFn: async () => {
      const params = new URLSearchParams({ limit: String(limit), sort: "popular" });
      if (selectedCity?.trim()) params.set("city", selectedCity.trim());
      const res = await fetch(`/api/products?${params.toString()}`, {
        next: { tags: ["products", "vitrina"], revalidate: 60 },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = (await res.json()) as {
        products?: ApiProduct[];
        dataStatus?: { productSlices?: "ok" | "unavailable" };
      };
      if (json.dataStatus?.productSlices === "unavailable") {
        console.warn("[marketplace] product slices are temporarily unavailable; cutaway images may be omitted");
      }
      return (json.products ?? []).map(mapApiProductToProduct);
    },
    staleTime: 60 * 1000,
    refetchOnWindowFocus: false,
    retry: 1,
  });
}

/* ------------------------------------------------------------------ *
 * Отзывы карточки товара (GET /api/products/[id] → reviews[])
 * ------------------------------------------------------------------ */

/** Сырой отзыв из ответа /api/products/[id] (все поля опциональны — API эволюционирует). */
interface ApiReview {
  id?: unknown;
  rating?: unknown;
  text?: unknown;
  pros?: unknown;
  cons?: unknown;
  helpfulCount?: unknown;
  createdAt?: unknown;
  photos?: unknown;
  author?: { id?: string | null; name?: string | null; avatar?: string | null } | null;
}

/**
 * mapApiReviewToReview — безопасное приведение к витринному типу Review.
 * НИКОГДА не бросает: любое отсутствующее/битое поле заменяется дефолтом.
 */
function mapApiReviewToReview(r: ApiReview): Review {
  const ratingRaw = Number(r.rating);
  const rating = Number.isFinite(ratingRaw) ? Math.min(5, Math.max(1, Math.round(ratingRaw))) : 0;
  const photos = Array.isArray(r.photos)
    ? r.photos.filter((u): u is string => typeof u === "string" && u.length > 0)
    : undefined;
  return {
    id: typeof r.id === "string" ? r.id : String(r.id ?? ""),
    author: r.author?.name || "Покупатель",
    avatar: r.author?.avatar || undefined,
    rating,
    text: typeof r.text === "string" ? r.text : "",
    date: typeof r.createdAt === "string" ? r.createdAt : "",
    photos: photos && photos.length > 0 ? photos : undefined,
    pros: typeof r.pros === "string" ? r.pros : null,
    cons: typeof r.cons === "string" ? r.cons : null,
  };
}

/**
 * useLiveProductDetail — карточка товара по id/slug (публичный GET /api/products/[id]).
 *
 * Зачем: ProductPage берёт товар из store.products, который гидрируется
 * списком /api/products асинхронно. При прямом переходе по ссылке
 * (/product?id=...) в store товара ещё нет — страница мгновенно показывала
 * «Товар не найден». Хук догружает карточку напрямую; null + loading=false
 * = товара нет в БД (честная 404-ветка).
 *
 * Возвращает { product, reviews }: reviews — approved-отзывы с именами
 * авторов (уже приведённые к витринному типу Review; [] при 404/ошибке).
 */
export function useLiveProductDetail(id: string | null | undefined) {
  return useQuery<{ product: StoreProduct | null; reviews: Review[] }>({
    queryKey: ["live-product-detail", id],
    queryFn: async () => {
      const res = await fetch(`/api/products/${id}`);
      if (res.status === 404) return { product: null, reviews: [] };
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = (await res.json()) as {
        product?: ApiProduct;
        slices?: ProductSliceItem[] | null;
        reviews?: ApiReview[];
        dataStatus?: { productSlices?: "ok" | "unavailable" };
      };
      if (json.dataStatus?.productSlices === "unavailable") {
        console.warn("[marketplace] product detail slices are temporarily unavailable");
      }
      const product = json.product
        ? mapApiProductToProduct({ ...json.product, slices: json.slices ?? [] })
        : null;
      return {
        product,
        reviews: (json.reviews ?? []).map(mapApiReviewToReview),
      };
    },
    enabled: Boolean(id),
    staleTime: 60 * 1000,
    refetchOnWindowFocus: false,
    retry: 1,
  });
}

// ==================== Live-услуги (/api/services) ====================

/** Сырая строка service_products из GET /api/services (snake_case, копейки). */
export interface ApiServiceRow {
  id: string;
  provider_id: string;
  provider_role: string;
  booking_resource_key: string | null;
  booking_resource_keys: string[] | null;
  title: string;
  description: string | null;
  category: string;
  price_type: string;
  price: number;
  old_price: number | null;
  duration_minutes: number | null;
  age_min: number | null;
  age_max: number | null;
  city: string | null;
  service_format: string;
  images: string[] | null;
  tags: string[] | null;
  includes: string[] | null;
  safety_note: string | null;
  customizable: boolean | null;
  suitable_for: string[] | null;
  is_active: boolean;
  is_verified: boolean;
  rating: number | null;
  reviews_count: number | null;
  bookings_count: number | null;
  created_at: string;
  provider?: {
    id: string;
    name: string | null;
    avatar_url: string | null;
    is_verified: boolean | null;
  } | null;
}

/** Копейки → рубли. */
function kopToRub(kop: number): number {
  return Math.round(kop / 100);
}

/** 90 → "1 ч 30 мин", 45 → "45 мин". */
function formatDuration(minutes: number | null): string | undefined {
  if (!minutes || minutes <= 0) return undefined;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (h && m) return `${h} ч ${m} мин`;
  if (h) return `${h} ч`;
  return `${m} мин`;
}

/** price_type → priceUnit сторового ServiceProduct. */
function mapPriceType(priceType: string): StoreServiceProduct["priceUnit"] {
  switch (priceType) {
    case "per_hour": return "hour";
    case "per_event": return "event";
    case "per_guest": return "person";
    default: return "item";
  }
}

type StoreServiceProduct = import("@/lib/types").ServiceProduct;

/**
 * mapApiServiceToServiceProduct — приведение live-строки БД к сторовому типу
 * ServiceProduct, который рендерит ServicesShopPage. Unknown-category
 * fallback → "animator_show" (группа «Аниматоры»), чтобы бейдж не был пустым.
 */
export function mapApiServiceToServiceProduct(s: ApiServiceRow): StoreServiceProduct {
  const KNOWN_CATEGORIES = new Set([
    "fireworks_indoor", "fireworks_outdoor", "fireworks_stage",
    "balloons_helium", "balloons_composition", "balloons_arch", "balloons_release",
    "animator_clown", "animator_hero", "animator_show", "animator_facepaint", "animator_quest",
    "game_zone", "photographer", "videographer", "music", "host",
    "print_gingerbread", "print_sugar_paper", "print_rice_paper", "print_wafer_paper",
    "print_chocolate", "print_icing_sheet", "print_custom_cookie", "print_edible_stickers",
    "print_design", "masterclass", "trampoline", "kids_room",
  ]);
  const category = (KNOWN_CATEGORIES.has(s.category) ? s.category : "animator_show") as import("@/lib/types").ServiceCategory;

  const created = new Date(s.created_at).getTime();
  const isNew = Date.now() - created < 14 * 24 * 60 * 60 * 1000;

  return {
    id: s.id,
    shopId: s.provider_id,
    shopName: s.provider?.name || "Партнёр платформы",
    shopAvatar: s.provider?.avatar_url || undefined,
    bookingResourceKey: s.booking_resource_key || undefined,
    bookingResourceKeys: s.booking_resource_keys || undefined,
    title: s.title,
    description: s.description || "",
    category,
    price: kopToRub(s.price),
    oldPrice: s.old_price ? kopToRub(s.old_price) : undefined,
    priceUnit: mapPriceType(s.price_type),
    images: s.images && s.images.length > 0 ? s.images : ["https://images.unsplash.com/photo-1530103862676-de8c9debad1d?w=800"],
    duration: formatDuration(s.duration_minutes),
    programDuration: s.duration_minutes ?? undefined,
    ageRange: s.age_min != null && s.age_max != null ? `${s.age_min}–${s.age_max} лет` : undefined,
    customizable: Boolean(s.customizable),
    suitableFor: s.suitable_for || [],
    rating: Number(s.rating ?? 0),
    reviewsCount: s.reviews_count ?? 0,
    isPopular: (s.bookings_count ?? 0) >= 50,
    isNew,
    inStock: 1,
    available: s.is_active,
    safetyNote: s.safety_note || undefined,
    productionTime: undefined,
  };
}

/**
 * useLiveServices — активные услуги из БД (через публичный /api/services).
 * Пустой список = в БД нет услуг (витрина остаётся на mock-fallback).
 */
export function useLiveServices(limit = 60) {
  return useQuery<StoreServiceProduct[]>({
    queryKey: ["live-services", limit],
    queryFn: async () => {
      const res = await fetch(`/api/services?limit=${limit}&sort=popular`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = (await res.json()) as { services?: ApiServiceRow[] };
      return (json.services ?? []).map(mapApiServiceToServiceProduct);
    },
    staleTime: 60 * 1000,
    refetchOnWindowFocus: false,
    retry: 1,
  });
}
