-- seed_vitrine.sql
-- ============================================================================
-- Демо-данные витрины: привязка seed-кондитеров (c0..c4) к auth.users,
-- товары, площадки, услуги. Идемпотентен (ON CONFLICT / WHERE NOT EXISTS).
--
-- Зачем auth.users: products.confectioner_id / venues.owner_id /
-- service_products.provider_id — UUID FK на auth.users (см. 0002/0011/0029),
-- а seed_confectioners.sql создаёт строки с userId-стабами ('u0'..'u8').
-- ============================================================================

-- ===== 1. Демо-пользователи auth.users (не логинятся, только владельцы записей) =====
INSERT INTO auth.users (instance_id, id, aud, role, email, encrypted_password, email_confirmed_at, raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
VALUES
  ('00000000-0000-0000-0000-000000000000', '11111111-1111-4111-8111-111111111101', 'authenticated', 'authenticated', 'seed-c0@conditera.local', '', now(), '{"provider":"email","providers":["email"]}', '{"name":"Seed Кондитер C0"}', now(), now()),
  ('00000000-0000-0000-0000-000000000000', '11111111-1111-4111-8111-111111111102', 'authenticated', 'authenticated', 'seed-c1@conditera.local', '', now(), '{"provider":"email","providers":["email"]}', '{"name":"Seed Кондитер C1"}', now(), now()),
  ('00000000-0000-0000-0000-000000000000', '11111111-1111-4111-8111-111111111103', 'authenticated', 'authenticated', 'seed-c2@conditera.local', '', now(), '{"provider":"email","providers":["email"]}', '{"name":"Seed Кондитер C2"}', now(), now()),
  ('00000000-0000-0000-0000-000000000000', '11111111-1111-4111-8111-111111111104', 'authenticated', 'authenticated', 'seed-venue@conditera.local', '', now(), '{"provider":"email","providers":["email"]}', '{"name":"Seed Владелец площадки"}', now(), now()),
  ('00000000-0000-0000-0000-000000000000', '11111111-1111-4111-8111-111111111105', 'authenticated', 'authenticated', 'seed-service@conditera.local', '', now(), '{"provider":"email","providers":["email"]}', '{"name":"Seed Провайдер услуг"}', now(), now()),
  ('00000000-0000-0000-0000-000000000000', '11111111-1111-4111-8111-111111111111', 'authenticated', 'authenticated', 'seed-c3@conditera.local', '', now(), '{"provider":"email","providers":["email"]}', '{"name":"Seed Кондитер C3"}', now(), now()),
  ('00000000-0000-0000-0000-000000000000', '11111111-1111-4111-8111-111111111112', 'authenticated', 'authenticated', 'seed-c4@conditera.local', '', now(), '{"provider":"email","providers":["email"]}', '{"name":"Seed Кондитер C4"}', now(), now())
ON CONFLICT (id) DO NOTHING;

-- ===== 2. Привязка seed-кондитеров к auth-UUID =====
-- Все 5 кондитеров витрины (c0..c4) привязаны к реальным auth-UUID —
-- легаси-стабы 'u0'..'u8' больше не используются (раньше c3/c4 висели
-- с userId 'u7'/'u8', которые не ссылались ни на один профиль).
UPDATE public.confectioners SET "userId" = '11111111-1111-4111-8111-111111111101' WHERE id = 'c0' AND "userId" <> '11111111-1111-4111-8111-111111111101';
UPDATE public.confectioners SET "userId" = '11111111-1111-4111-8111-111111111102' WHERE id = 'c1' AND "userId" <> '11111111-1111-4111-8111-111111111102';
UPDATE public.confectioners SET "userId" = '11111111-1111-4111-8111-111111111103' WHERE id = 'c2' AND "userId" <> '11111111-1111-4111-8111-111111111103';
UPDATE public.confectioners SET "userId" = '11111111-1111-4111-8111-111111111111' WHERE id = 'c3' AND "userId" <> '11111111-1111-4111-8111-111111111111';
UPDATE public.confectioners SET "userId" = '11111111-1111-4111-8111-111111111112' WHERE id = 'c4' AND "userId" <> '11111111-1111-4111-8111-111111111112';

-- ===== 3. Товары (12 шт., витрина /catalog) =====
INSERT INTO public.products (id, confectioner_id, category_id, slug, title, description, long_description, price, old_price, weight_grams, servings, tags, dietary_features, status, is_featured, views_count, sales_count, rating_average, reviews_count, published_at)
VALUES
  ('aaaaaaaa-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111101', (SELECT id FROM public.product_categories WHERE slug='cakes'), 'svadebnyy-tort-yagodnyy-barhat', 'Свадебный торт «Ягодный бархат»', 'Трёхъярусный торт с муссом из красных ягод и бархатными коржами', 'Нежные бархатные коржи, крем-чиз на сливках, прослойка из малины и клубники. Оформление живыми цветами (съедобные).', 18500, 21000, 5500, 35, ARRAY['свадебный','ягодный','мусс'], ARRAY['без консервантов']::text[], 'published', true, 1240, 32, 5.0, 12, now()),
  ('aaaaaaaa-0000-4000-8000-000000000002', '11111111-1111-4111-8111-111111111101', (SELECT id FROM public.product_categories WHERE slug='cakes'), 'tort-napoleon-domashniy', 'Домашний «Наполеон»', '24 коржа, заварной крем на настоящей ванили', 'Классический наполеон: тончайшие коржи, насыщенный заварной крем, ваниль Мадагаскар. Готовим за сутки — пропитка идеальная.', 2400, NULL, 1600, 12, ARRAY['наполеон','классика'], ARRAY['содержит глютен','молочные продукты']::text[], 'published', false, 860, 54, 4.9, 21, now()),
  ('aaaaaaaa-0000-4000-8000-000000000003', '11111111-1111-4111-8111-111111111101', (SELECT id FROM public.product_categories WHERE slug='bento'), 'bento-tort-nezhnyy', 'Бенто-торт «Нежность»', 'Мини-торт 10 см на двоих — идеальный подарок', 'Бенто-торт с надписью на выбор: порционный, аккуратный, в крафт-коробке с ложечкой.', 1200, 1400, 450, 2, ARRAY['бенто','подарок'], ARRAY[]::text[], 'published', true, 2100, 96, 4.8, 40, now()),
  ('aaaaaaaa-0000-4000-8000-000000000004', '11111111-1111-4111-8111-111111111102', (SELECT id FROM public.product_categories WHERE slug='cupcakes'), 'kapkeyki-vanilnyye-12', 'Капкейки ванильные (12 шт.)', 'Ванильные капкейки с шапочкой крем-чиз', 'Нежная ванильная крошка, стабильный крем-чиз, декор по теме праздника.', 1900, NULL, 1100, 12, ARRAY['капкейки','детский'], ARRAY[]::text[], 'published', false, 700, 71, 4.7, 18, now()),
  ('aaaaaaaa-0000-4000-8000-000000000005', '11111111-1111-4111-8111-111111111102', (SELECT id FROM public.product_categories WHERE slug='macarons'), 'makarons-assorti-15', 'Макаронс ассорти (15 шт.)', '15 вкусов в одной коробке: от фисташки до солёной карамели', 'Классические миндальные макаронс ручной работы. Коробка крафт с лентой.', 2600, 2900, 700, 15, ARRAY['макаронс','десерт'], ARRAY['содержит орехи']::text[], 'published', true, 1900, 88, 4.9, 33, now()),
  ('aaaaaaaa-0000-4000-8000-000000000006', '11111111-1111-4111-8111-111111111102', (SELECT id FROM public.product_categories WHERE slug='gingerbread'), 'pryaniki-rospis-9', 'Имбирные пряники с росписью (9 шт.)', 'Пряники ручной росписи — любой сюжет', 'Медовые пряники с глазурной росписью: имена, даты, персонажи. Срок — 3 дня.', 1500, NULL, 600, 9, ARRAY['пряники','роспись','подарок'], ARRAY['содержит глютен']::text[], 'published', false, 1100, 120, 4.8, 47, now()),
  ('aaaaaaaa-0000-4000-8000-000000000007', '11111111-1111-4111-8111-111111111103', (SELECT id FROM public.product_categories WHERE slug='realistic_cakes'), 'tort-korovka-3d', '3D-торт «Коровка»', 'Реалистичный торт-скульптура — раскрасит любой праздник', 'Полностью съедобная скульптура на основе риc-криспис и мастики. Диаметр 25 см.', 6500, NULL, 2800, 15, ARRAY['3d','детский','реалистичный'], ARRAY[]::text[], 'published', true, 3300, 41, 5.0, 26, now()),
  ('aaaaaaaa-0000-4000-8000-000000000008', '11111111-1111-4111-8111-111111111103', (SELECT id FROM public.product_categories WHERE slug='zephyr_bouquets'), 'buquet-zeefirnyy', 'Зефирный букет «Пион»', 'Букет из зефира ручной посадки — съедобная альтернатива цветам', '12 зефирных «пионов» на шпажках в крафтовой обёртке. Хранится 5 дней.', 3200, 3600, 900, 12, ARRAY['зефир','букет','подарок'], ARRAY['без глютена']::text[], 'published', false, 1500, 63, 4.9, 29, now()),
  ('aaaaaaaa-0000-4000-8000-000000000009', '11111111-1111-4111-8111-111111111101', (SELECT id FROM public.product_categories WHERE slug='pastila'), 'pastila-yabloko-bez-sahara', 'Пастила яблочная без сахара (200 г)', 'Только яблоки — 100% фруктовая пастила', 'Сушка при 55°C сохраняет витамины. Без сахара, глютена и консервантов.', 690, NULL, 200, 4, ARRAY['пастила','пп'], ARRAY['без сахара','без глютена','веган']::text[], 'published', false, 900, 140, 4.7, 52, now()),
  ('aaaaaaaa-0000-4000-8000-00000000000a', '11111111-1111-4111-8111-111111111102', (SELECT id FROM public.product_categories WHERE slug='chocolate'), 'chokolatnyy-candy-bar', 'Кэнди-бар шоколадный (30 персон)', 'Шоколадные конфеты ручной работы для кэнди-бара', 'Ассорти из 6 видов конфет: трюфели, пралине, карамель, женьшень.', 5900, NULL, 1800, 30, ARRAY['шоколад','кэнди-бар'], ARRAY['содержит орехи']::text[], 'published', false, 640, 22, 4.8, 14, now()),
  ('aaaaaaaa-0000-4000-8000-00000000000b', '11111111-1111-4111-8111-111111111103', (SELECT id FROM public.product_categories WHERE slug='desserts'), 'deserty-portSIONnyye-20', 'Порционные десерты (20 шт.)', 'Набор муссовых десертов для фуршета', '20 порций: тирамису, панна-котта, чизкейк, малиновый мусс. В индивидуальных стаканах.', 4400, 4900, 2200, 20, ARRAY['десерты','фуршет'], ARRAY[]::text[], 'published', true, 1750, 58, 4.9, 31, now()),
  ('aaaaaaaa-0000-4000-8000-00000000000c', '11111111-1111-4111-8111-111111111103', (SELECT id FROM public.product_categories WHERE slug='lollipops'), 'lollipop-candy-bar-25', 'Леденцы на палочках (25 шт.)', 'Яркие леденцы ручной тяги для детского праздника', 'Натуральные красители, индивидуальная упаковка с этикеткой.', 2500, NULL, 900, 25, ARRAY['леденцы','детский'], ARRAY[]::text[], 'published', false, 800, 90, 4.6, 25, now())
ON CONFLICT (id) DO NOTHING;

-- Демонстрационный свадебный торт должен иметь сконфигурированное время,
-- иначе Acceptance Engine корректно блокирует оплачиваемый checkout.
UPDATE public.products
SET production_time_hours = 4
WHERE id = 'aaaaaaaa-0000-4000-8000-000000000001'
  AND (production_time_hours IS NULL OR production_time_hours <= 0);

-- ===== 4. Площадки (4 шт., витрина /venues) =====
INSERT INTO public.venues (id, owner_id, name, description, address, city, region, capacity, price_per_hour, min_rent_hours, images, amenities, contacts, rules, is_active, is_verified, rating, reviews_count, bookings_count)
VALUES
  ('bbbbbbbb-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111104', 'Лофт «Восток»', 'Просторный лофт с панорамными окнами и профессиональной кухней — идеален для свадеб и корпоративов.', 'г. Москва, ул. Восточная, 15, 2 этаж', 'Москва', 'Москва', 80, 350000, 3, ARRAY['https://images.unsplash.com/photo-1519167758481-83f550bb49b3?w=800','https://images.unsplash.com/photo-1464366400600-7168b8af9bc3?w=800'], ARRAY['kitchen','sound','parking','wifi','projector'], '{"phone":"+7 495 123-45-67","telegram":"@loftvostok"}', 'Курение запрещено. Шумные мероприятия до 23:00. Депозит 50%.', true, true, 4.9, 27, 63),
  ('bbbbbbbb-0000-4000-8000-000000000002', '11111111-1111-4111-8111-111111111104', 'Банкетный зал «Уездная усадьба»', 'Зал в стиле дореволюционной усадьбы: лепнина, хрусталь, камин. Авторская сервировка.', 'г. Волоколамск, ул. Усадебная, 3', 'Волоколамск', 'Московская область', 60, 250000, 4, ARRAY['https://images.unsplash.com/photo-1519671482749-fd09be7ccebf?w=800'], ARRAY['fireplace','sound','parking','wardrobe'], '{"phone":"+7 496 111-22-33"}', 'Фуршет от кейтеринга площадки или согласованных партнёров.', true, true, 4.8, 19, 41),
  ('bbbbbbbb-0000-4000-8000-000000000003', '11111111-1111-4111-8111-111111111104', 'Детская студия «Сладкий город»', 'Яркая студия для детских праздников: игровая зона, аниматоры, сладкий стол.', 'г. Москва, Ленинский пр-т, 88', 'Москва', 'Москва', 30, 180000, 2, ARRAY['https://images.unsplash.com/photo-1513889961551-628c1e5e2ee9?w=800'], ARRAY['kids_zone','sound','parking','wifi'], '{"phone":"+7 495 777-88-99","telegram":"@sweetcity"}', 'Дети — только в сопровождении взрослых. Аниматоры — по договорённости.', true, true, 4.7, 34, 87),
  ('bbbbbbbb-0000-4000-8000-000000000004', '11111111-1111-4111-8111-111111111104', 'Терраса «Закат»', 'Летняя терраса с видом на реку: живая музыка, гирлянды, открытая кухня.', 'г. Казань, ул. Речная, 7', 'Казань', 'Татарстан', 50, 220000, 3, ARRAY['https://images.unsplash.com/photo-1470337458703-46ad1756a187?w=800'], ARRAY['terrace','grill','sound','parking'], '{"phone":"+7 843 222-33-44"}', 'Сезон: май–сентябрь. Резерв от 3 часов.', true, false, 4.6, 12, 23)
ON CONFLICT (id) DO NOTHING;

-- ===== 5. Услуги (7 шт., витрина «Услуги и площадки») =====
INSERT INTO public.service_products (id, provider_id, provider_role, title, description, category, price_type, price, duration_minutes, age_min, age_max, city, service_format, images, tags, includes, suitable_for, is_active, rating, reviews_count, bookings_count)
VALUES
  ('cccccccc-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111105', 'ANIMATOR_AGENCY', 'Аниматоры «Пираты» и «Принцессы»', 'Профессиональные аниматоры с реквизитом и игровой программой.', 'animators', 'per_hour', 450000, 120, 3, 12, 'Москва', 'both', ARRAY['https://images.unsplash.com/photo-1503454537195-1dcabb73ffb9?w=800'], ARRAY['аниматоры','детский'], ARRAY['2 аниматора','реквизит','музыка'], ARRAY['детский праздник','день рождения'], true, 4.9, 41, 66),
  ('cccccccc-0000-4000-8000-000000000002', '11111111-1111-4111-8111-111111111105', 'ANIMATOR_AGENCY', 'Шоу мыльных пузырей', 'Гигантские пузыри, пузыри-«кокон», огненное шоу-доп.', 'show', 'fixed', 1200000, 60, 3, 14, 'Москва', 'travel', ARRAY['https://images.unsplash.com/photo-1516450360452-9312f5e86fc7?w=800'], ARRAY['шоу','интерактив'], ARRAY['трюки','газовые пузыри','фото-сессия'], ARRAY['детский праздник','выпускной'], true, 4.8, 28, 37),
  ('cccccccc-0000-4000-8000-000000000003', '11111111-1111-4111-8111-111111111105', 'KIDS_CLUB', 'Мастер-класс «Кондитер-мини»', 'Дети готовят капкейки и украшают их сами. Всё оборудование и фартуки — наши.', 'masterclass', 'per_guest', 180000, 90, 5, 14, 'Волоколамск', 'venue', ARRAY['https://images.unsplash.com/photo-1556910103-1c02745aae4d?w=800'], ARRAY['мастер-класс','кондитер'], ARRAY['ингредиенты','фартук','коробочка с собой'], ARRAY['детский праздник','школьный выпуск'], true, 5.0, 19, 24),
  ('cccccccc-0000-4000-8000-000000000004', '11111111-1111-4111-8111-111111111105', 'RECREATION_CENTER', 'День рождения в загородном клубе', 'Банный комплекс, зона BBQ, прокат велосипедов и ламы-фотосессия.', 'recreation', 'per_hour', 600000, 240, 0, 99, 'Волоколамск', 'venue', ARRAY['https://images.unsplash.com/photo-1506905925346-21bda4d32df4?w=800'], ARRAY['загород','баня','bbq'], ARRAY['мангал','купель','парковка'], ARRAY['день рождения','корпоратив'], true, 4.7, 22, 18),
  ('cccccccc-0000-4000-8000-000000000005', '11111111-1111-4111-8111-111111111105', 'EVENT_ORGANIZER', 'Организация праздника «под ключ»', 'Концепция, площадка, кейтеринг, декор, ведущий, фотограф — одним пакетом.', 'organization', 'per_event', 15000000, 480, 0, 99, 'Москва', 'both', ARRAY['https://images.unsplash.com/photo-1492684223066-81342ee5ff30?w=800'], ARRAY['под ключ','организация'], ARRAY['продюсер','координатор','смета'], ARRAY['свадьба','корпоратив','юбилей'], true, 4.9, 15, 9),
  ('cccccccc-0000-4000-8000-000000000006', '11111111-1111-4111-8111-111111111105', 'FOOD_SERVICE', 'Кейтеринг фуршета (от 30 гостей)', 'Выездной фуршет: официанты, сервировка, авторское меню.', 'catering', 'per_guest', 320000, 300, 18, 99, 'Москва', 'travel', ARRAY['https://images.unsplash.com/photo-1555244162-803834f70033?w=800'], ARRAY['кейтеринг','фуршет'], ARRAY['официанты','сервировка','текстиль'], ARRAY['корпоратив','свадьба'], true, 4.8, 24, 21),
  ('cccccccc-0000-4000-8000-000000000007', '11111111-1111-4111-8111-111111111105', 'FOOD_SERVICE', 'Торты на реализацию для кофеен', 'Поставки порционных десертов и тортов для HoReCa. Договор, отчёты, замена ассортимента.', 'wholesale', 'fixed', 85000, 60, 0, 99, 'Казань', 'travel', ARRAY['https://images.unsplash.com/photo-1488477181946-6428a0291777?w=800'], ARRAY['horeca','опт'], ARRAY['доставка','договор','замена брака'], ARRAY['кофейни','рестораны'], true, 4.6, 11, 14)
ON CONFLICT (id) DO NOTHING;

NOTIFY pgrst, 'reload schema';

-- GoTrue scans nullable identity/token columns into strings; SQL-seeded users must be normalized.
UPDATE auth.users
SET instance_id = COALESCE(instance_id, '00000000-0000-0000-0000-000000000000'::uuid),
    confirmed_at = COALESCE(confirmed_at, email_confirmed_at, now()),
    aud = COALESCE(aud, 'authenticated'),
    role = COALESCE(role, 'authenticated'),
    raw_app_meta_data = COALESCE(raw_app_meta_data, '{"provider":"email","providers":["email"]}'::jsonb),
    raw_user_meta_data = COALESCE(raw_user_meta_data, '{}'::jsonb),
    is_super_admin = COALESCE(is_super_admin, false),
    confirmation_token = COALESCE(confirmation_token, ''),
    recovery_token = COALESCE(recovery_token, ''),
    email_change_token = COALESCE(email_change_token, ''),
    email_change = COALESCE(email_change, '');
