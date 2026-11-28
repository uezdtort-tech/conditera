-- 0123_city_directory.sql
-- Canonical city directory for SSR-aware city selection.
CREATE TABLE IF NOT EXISTS public.cities (
  id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  name TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  region TEXT,
  latitude DOUBLE PRECISION,
  longitude DOUBLE PRECISION,
  is_major BOOLEAN NOT NULL DEFAULT FALSE,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT cities_latitude_range CHECK (latitude IS NULL OR latitude BETWEEN -90 AND 90),
  CONSTRAINT cities_longitude_range CHECK (longitude IS NULL OR longitude BETWEEN -180 AND 180)
);
CREATE INDEX IF NOT EXISTS cities_active_major_sort_idx ON public.cities (is_active, is_major DESC, sort_order, name);
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE INDEX IF NOT EXISTS cities_name_search_idx ON public.cities USING gin (name gin_trgm_ops);

INSERT INTO public.cities (name, slug, region, latitude, longitude, is_major, sort_order)
VALUES
 ('Москва','moskva','Москва',55.7558,37.6173,TRUE,1),
 ('Санкт-Петербург','sankt-peterburg','Санкт-Петербург',59.9343,30.3351,TRUE,2),
 ('Казань','kazan','Республика Татарстан',55.8304,49.0661,TRUE,3),
 ('Новосибирск','novosibirsk','Новосибирская область',55.0084,82.9357,TRUE,4),
 ('Екатеринбург','ekaterinburg','Свердловская область',56.8389,60.6057,TRUE,5),
 ('Нижний Новгород','nizhniy-novgorod','Нижегородская область',56.2965,43.9361,TRUE,6),
 ('Самара','samara','Самарская область',53.1959,50.1008,TRUE,7),
 ('Краснодар','krasnodar','Краснодарский край',45.0355,38.9753,TRUE,8),
 ('Ростов-на-Дону','rostov-na-donu','Ростовская область',47.2357,39.7015,TRUE,9),
 ('Тула','tula','Тульская область',54.1961,37.6182,TRUE,10),
 ('Вологда','vologda','Вологодская область',59.2184,39.8916,TRUE,11),
 ('Уфа','ufa','Республика Башкортостан',54.7388,55.9721,TRUE,12),
 ('Пермь','perm','Пермский край',58.0105,56.2502,TRUE,13),
 ('Челябинск','chelyabinsk','Челябинская область',55.1644,61.4368,TRUE,14),
 ('Омск','omsk','Омская область',54.9893,73.3682,TRUE,15),
 ('Воронеж','voronezh','Воронежская область',51.6608,39.2003,TRUE,16)
ON CONFLICT (slug) DO UPDATE SET
 name=EXCLUDED.name, region=EXCLUDED.region, latitude=EXCLUDED.latitude,
 longitude=EXCLUDED.longitude, is_major=EXCLUDED.is_major, sort_order=EXCLUDED.sort_order;

ALTER TABLE public.cities ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS cities_public_read ON public.cities;
CREATE POLICY cities_public_read ON public.cities FOR SELECT TO anon, authenticated USING (is_active = TRUE);
GRANT SELECT ON public.cities TO anon, authenticated;
