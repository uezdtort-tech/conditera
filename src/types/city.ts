/**
 * Базовая сущность города
 */
export interface City {
  id: string;
  name: string;
  slug: string;
  region: string | null;
  latitude: number | null;
  longitude: number | null;
  isMajor: boolean;
}

/** Город с расстоянием (км), используется при обратном геокодировании. */
export interface CityWithDistance extends City {
  distance: number;
}

/** Универсальные метаданные пагинации. */
export interface PaginationMeta {
  page: number;
  limit: number;
  total: number;
  totalPages: number;
  hasNextPage: boolean;
  hasPrevPage: boolean;
}

/** Параметры пагинации из query string. */
export interface PaginationParams {
  page?: number;
  limit?: number;
}

export interface ApiResponse<T> {
  data: T;
  meta?: Record<string, unknown>;
  error?: {
    code: string;
    message: string;
  };
}

export interface PaginatedResponse<T> extends ApiResponse<T[]> {
  meta: PaginationMeta & Record<string, unknown>;
}

// GET /api/cities/search
export interface CitiesSearchParams extends PaginationParams {
  q: string;
}

export interface CitiesSearchMeta extends PaginationMeta {
  query: string;
}

export type CitiesSearchResponse = PaginatedResponse<City> & {
  meta: CitiesSearchMeta;
};

// GET /api/cities/major
export type MajorCitiesParams = PaginationParams;
export type MajorCitiesResponse = PaginatedResponse<City>;

// GET /api/geo/ip
export type GeoConfidence = "high" | "medium" | "low" | "none";

export interface GeoIpSuccess {
  city: City;
  source: "ip";
  confidence: Exclude<GeoConfidence, "none">;
}

export interface GeoIpFallback {
  city: null;
  source: "ip";
  confidence: "none";
  fallback: Pick<City, "id" | "name" | "slug">;
}

export type GeoIpData = GeoIpSuccess | GeoIpFallback;
export type GeoIpResponse = ApiResponse<GeoIpData>;

// POST /api/geo/reverse
export interface ReverseGeoBody {
  latitude: number;
  longitude: number;
}

export interface ReverseGeoSuccess {
  city: City;
  distance?: number;
  source: "geolocation";
}

export interface ReverseGeoNearest {
  city: null;
  nearest: CityWithDistance;
  source: "geolocation";
}

export type ReverseGeoData = ReverseGeoSuccess | ReverseGeoNearest;
export type ReverseGeoResponse = ApiResponse<ReverseGeoData>;

// Клиентские типы
export interface StoredCity {
  id: string;
  name: string;
  slug: string;
}

export interface CityState {
  city: City | null;
  isLoading: boolean;
  isDetected: boolean;
  source: "storage" | "geo" | "ip" | "manual" | null;
  error: string | null;
}
