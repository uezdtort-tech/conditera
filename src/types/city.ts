export interface City {
  id: string;
  name: string;
  slug: string;
  region: string | null;
  latitude: number | null;
  longitude: number | null;
  isMajor: boolean;
}
export interface CityWithDistance extends City { distance: number; }
export interface ApiResponse<T> {
  data: T;
  meta?: Record<string, unknown>;
  error?: { code: string; message: string };
}
export interface CitiesSearchParams { q: string; limit?: number; }
export interface CitiesSearchMeta { query: string; total: number; limit: number; }
export type CitiesSearchResponse = ApiResponse<City[]> & { meta: CitiesSearchMeta };
export type MajorCitiesResponse = ApiResponse<City[]>;
export type GeoConfidence = "high" | "medium" | "low" | "none";
export interface GeoIpSuccess { city: City; source: "ip"; confidence: Exclude<GeoConfidence, "none">; }
export interface GeoIpFallback {
  city: null; source: "ip"; confidence: "none";
  fallback: Pick<City, "id" | "name" | "slug">;
}
export type GeoIpData = GeoIpSuccess | GeoIpFallback;
export type GeoIpResponse = ApiResponse<GeoIpData>;
export interface ReverseGeoBody { latitude: number; longitude: number; }
export interface ReverseGeoSuccess { city: City; distance?: number; source: "geolocation"; }
export interface ReverseGeoNearest { city: null; nearest: CityWithDistance; source: "geolocation"; }
export type ReverseGeoData = ReverseGeoSuccess | ReverseGeoNearest;
export type ReverseGeoResponse = ApiResponse<ReverseGeoData>;
export interface StoredCity { id: string; name: string; slug: string; }
export interface CityState {
  city: City | null; isLoading: boolean; isDetected: boolean;
  source: "storage" | "geo" | "ip" | "manual" | null; error: string | null;
}
