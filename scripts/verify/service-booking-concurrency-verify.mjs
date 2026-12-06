import { Client, Pool } from "pg";
import { randomUUID } from "node:crypto";

const connectionString = process.env.PGURL || process.env.DATABASE_URL;
if (!connectionString) throw new Error("PGURL or DATABASE_URL is required");

const runId = randomUUID();
const pool = new Pool({ connectionString, max: 8, application_name: "conditera-service-booking-concurrency" });
const setup = new Client({ connectionString, application_name: "conditera-service-booking-fixture" });
const createdProducts = [];
const createdBookings = [];
const checks = [];

function check(name, ok, detail = "") {
  checks.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
}

async function createService(providerId, title, resourceKeys) {
  const keys = [...new Set(resourceKeys)];
  const result = await setup.query(
    `INSERT INTO public.service_products
       (provider_id, title, category, price_type, price, booking_resource_key, booking_resource_keys, is_active)
     VALUES ($1::uuid, $2, 'animator_show', 'per_hour', 100000, $3, $4::text[], TRUE)
     RETURNING id::text`,
    [providerId, title, keys[0] ?? null, keys]
  );
  createdProducts.push(result.rows[0].id);
  return result.rows[0].id;
}

async function createBooking(serviceProductId, providerId, date, startTime, endTime, label) {
  try {
    const result = await pool.query(
      `INSERT INTO public.service_bookings
         (service_product_id, user_id, provider_id, booking_date, start_time, end_time, comment, status)
       VALUES ($1::uuid, $2::uuid, $2::uuid, $3::date, $4, $5, $6, 'pending')
       RETURNING id::text, resource_key, slot_start_at, slot_end_at`,
      [serviceProductId, providerId, date, startTime, endTime, `booking-slot-verify:${runId}:${label}`]
    );
    createdBookings.push(result.rows[0].id);
    return { ok: true, row: result.rows[0] };
  } catch (error) {
    return { ok: false, code: error.code, message: error.message };
  }
}

async function main() {
  await setup.connect();
  try {
  const providerResult = await setup.query(
    `SELECT id::text AS id
       FROM auth.users
      ORDER BY created_at
      LIMIT 1`
  );
  if (!providerResult.rows[0]?.id) throw new Error("No seeded auth user is available for the isolated booking test");
  const providerId = providerResult.rows[0].id;
  const bookingDate = new Date(Date.now() + 35 * 86400000).toISOString().slice(0, 10);

  const sharedKey = `acc-resource-shared-${runId}`;
  const independentKeyA = `acc-resource-a-${runId}`;
  const independentKeyB = `acc-resource-b-${runId}`;
  const sharedA = await createService(providerId, `ACC booking shared A ${runId}`, [sharedKey, `game-room-a-${runId}`]);
  const sharedB = await createService(providerId, `ACC booking shared B ${runId}`, [sharedKey, `game-room-b-${runId}`]);
  const roomA = await createService(providerId, `ACC booking room A ${runId}`, [`shared-room-${runId}`, `animator-a-${runId}`]);
  const roomB = await createService(providerId, `ACC booking room B ${runId}`, [`shared-room-${runId}`, `projector-b-${runId}`]);
  const independentA = await createService(providerId, `ACC booking independent A ${runId}`, [independentKeyA]);
  const independentB = await createService(providerId, `ACC booking independent B ${runId}`, [independentKeyB]);
  const adjacent = await createService(providerId, `ACC booking adjacent ${runId}`, [`acc-resource-adjacent-${runId}`]);
  const fullDay = await createService(providerId, `ACC booking full day ${runId}`, [`acc-resource-full-day-${runId}`]);

  // Same provider + same shared resource + overlapping time, on independent DB connections.
  const race = await Promise.all([
    createBooking(sharedA, providerId, bookingDate, "10:00", "12:00", "race-a"),
    createBooking(sharedB, providerId, bookingDate, "10:30", "11:30", "race-b"),
  ]);
  const raceSuccess = race.filter((result) => result.ok);
  const raceConflicts = race.filter((result) => !result.ok && result.code === "23P01");
  check("одна общая игровая зона/команда не бронируется дважды параллельно", raceSuccess.length === 1 && raceConflicts.length === 1,
    `success=${raceSuccess.length}, exclusion_conflicts=${raceConflicts.length}, errors=${race.filter(x=>!x.ok).map(x=>x.code).join(",")}`);

  const sharedRoom = await Promise.all([
    createBooking(roomA, providerId, bookingDate, "13:00", "15:00", "room-a"),
    createBooking(roomB, providerId, bookingDate, "13:30", "14:30", "room-b"),
  ]);

  // Opposite client-side resource order must still acquire DB locks canonically.
  const multiKeyA = `acc-resource-multi-a-${runId}`;
  const multiKeyB = `acc-resource-multi-b-${runId}`;
  const multiA = await createService(providerId, `ACC booking multi A ${runId}`, [multiKeyA, multiKeyB]);
  const multiB = await createService(providerId, `ACC booking multi B ${runId}`, [multiKeyB, multiKeyA]);
  const multiRace = await Promise.all([
    createBooking(multiA, providerId, bookingDate, "16:00", "18:00", "multi-a"),
    createBooking(multiB, providerId, bookingDate, "16:30", "17:30", "multi-b"),
  ]);
  check("наборы общих ресурсов в обратном порядке не вызывают deadlock",
    multiRace.filter((result) => result.ok).length === 1 &&
    multiRace.filter((result) => !result.ok && result.code === "23P01").length === 1,
    multiRace.map((result) => result.ok ? "ok" : result.code).join(","));
  check("общий зал блокирует бронь даже при разных аниматорах и оборудовании",
    sharedRoom.filter((result) => result.ok).length === 1 &&
    sharedRoom.filter((result) => !result.ok && result.code === "23P01").length === 1,
    sharedRoom.map((result) => result.ok ? "ok" : result.code).join(","));

  // Different resources belonging to the same agency may operate in parallel.
  const independent = await Promise.all([
    createBooking(independentA, providerId, bookingDate, "10:00", "12:00", "independent-a"),
    createBooking(independentB, providerId, bookingDate, "10:00", "12:00", "independent-b"),
  ]);
  check("разные игровые зоны одного агентства могут работать параллельно", independent.every((result) => result.ok),
    independent.map((result) => result.ok ? "ok" : result.code).join(","));

  // Half-open intervals permit back-to-back bookings without overlap.
  const adjacentResults = await Promise.all([
    createBooking(adjacent, providerId, bookingDate, "10:00", "11:00", "adjacent-a"),
    createBooking(adjacent, providerId, bookingDate, "11:00", "12:00", "adjacent-b"),
  ]);
  check("смежные слоты одного ресурса разрешены", adjacentResults.every((result) => result.ok),
    adjacentResults.map((result) => result.ok ? "ok" : result.code).join(","));

  // No times means a full-day reservation; it blocks a later timed booking.
  const fullDayResult = await createBooking(fullDay, providerId, bookingDate, null, null, "full-day");
  const blockedByFullDay = await createBooking(fullDay, providerId, bookingDate, "15:00", "16:00", "after-full-day");
  check("бронь без времени резервирует весь день", fullDayResult.ok && !blockedByFullDay.ok && blockedByFullDay.code === "23P01",
    `full_day=${fullDayResult.ok}, timed=${blockedByFullDay.ok ? "unexpected success" : blockedByFullDay.code}`);

  const resourceRows = await setup.query(
    `SELECT count(DISTINCT reservation.resource_key)::int AS count
       FROM public.service_booking_resource_reservations reservation
       JOIN public.service_bookings booking ON booking.id = reservation.booking_id
      WHERE booking.comment LIKE $1`,
    [`booking-slot-verify:${runId}:%`]
  );
  check("ресурсный ключ фиксируется триггером БД", Number(resourceRows.rows[0]?.count) >= 7,
    `distinct resources=${resourceRows.rows[0]?.count}`);

  const failed = checks.filter((item) => !item.ok);
  console.log(`\nSUMMARY: ${checks.length - failed.length}/${checks.length} passed`);
  if (failed.length) process.exitCode = 1;
  } finally {
  if (createdBookings.length) {
    await setup.query("DELETE FROM public.service_bookings WHERE id = ANY($1::uuid[])", [createdBookings]).catch(() => {});
  }
  if (createdProducts.length) {
    await setup.query("DELETE FROM public.service_products WHERE id = ANY($1::uuid[])", [createdProducts]).catch(() => {});
  }
  await pool.end().catch(() => {});
  await setup.end().catch(() => {});
}
}

main().catch((error) => {
  console.error("SERVICE BOOKING CONCURRENCY: FAIL", error);
  process.exitCode = 1;
});
