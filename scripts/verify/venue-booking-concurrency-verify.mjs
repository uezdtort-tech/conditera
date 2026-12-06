import { Client, Pool } from "pg";
import { randomUUID } from "node:crypto";

const connectionString = process.env.PGURL || process.env.DATABASE_URL;
if (!connectionString) throw new Error("PGURL or DATABASE_URL is required");

const runId = randomUUID();
const pool = new Pool({ connectionString, max: 8, application_name: "conditera-venue-booking-concurrency" });
const setup = new Client({ connectionString, application_name: "conditera-venue-booking-fixture" });
const createdBookings = [];
let venueId;
const checks = [];

function check(name, ok, detail = "") {
  checks.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
}

async function createBooking(userId, eventDate, startTime, endTime, label) {
  try {
    const result = await pool.query(
      `INSERT INTO public.venue_bookings
         (venue_id, user_id, event_date, start_time, end_time, status, message)
       VALUES ($1::uuid, $2::uuid, $3::date, $4, $5, 'pending', $6)
       RETURNING id::text, slot_start_at, slot_end_at`,
      [venueId, userId, eventDate, startTime, endTime, `venue-slot-verify:${runId}:${label}`]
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
    const user = await setup.query("SELECT id::text AS id FROM auth.users ORDER BY created_at LIMIT 1");
    if (!user.rows[0]?.id) throw new Error("No seeded auth user is available for the venue booking test");
    const userId = user.rows[0].id;
    const eventDate = new Date(Date.now() + 40 * 86400000).toISOString().slice(0, 10);
    const fullDayDate = new Date(Date.now() + 41 * 86400000).toISOString().slice(0, 10);

    const venue = await setup.query(
      `INSERT INTO public.venues
         (owner_id, name, address, city, region, capacity, price_per_hour, min_rent_hours, is_active)
       VALUES ($1::uuid, $2, 'Тестовый адрес, 1', 'Москва', 'Москва', 80, 100000, 1, TRUE)
       RETURNING id::text`,
      [userId, `Concurrency venue ${runId}`]
    );
    venueId = venue.rows[0].id;

    // Two independent connections race for the same venue/time interval.
    const race = await Promise.all([
      createBooking(userId, eventDate, "10:00", "12:00", "race-a"),
      createBooking(userId, eventDate, "11:00", "13:00", "race-b"),
    ]);
    const winners = race.filter((result) => result.ok);
    const conflicts = race.filter((result) => !result.ok && result.code === "23P01");
    check("одна площадка не принимает два пересекающихся заказа одновременно",
      winners.length === 1 && conflicts.length === 1,
      `success=${winners.length}, exclusion_conflicts=${conflicts.length}, errors=${race.filter(x => !x.ok).map(x => x.code).join(",")}`);

    // Adjacent [start,end) intervals are not overlapping.
    const adjacent = await Promise.all([
      createBooking(userId, eventDate, "13:00", "14:00", "adjacent-a"),
      createBooking(userId, eventDate, "14:00", "15:00", "adjacent-b"),
    ]);
    check("смежные интервалы одной площадки разрешены", adjacent.every((result) => result.ok),
      adjacent.map((result) => result.ok ? "ok" : result.code).join(","));

    // Cancelling an active reservation releases the slot at the database boundary.
    const winningBooking = winners[0]?.row?.id;
    if (winningBooking) {
      await setup.query("UPDATE public.venue_bookings SET status = 'cancelled' WHERE id = $1::uuid", [winningBooking]);
      const reuse = await createBooking(userId, eventDate, "10:00", "12:00", "released-slot");
      check("отмена освобождает временной слот", reuse.ok, reuse.ok ? "" : reuse.code);
    } else {
      check("отмена освобождает временной слот", false, "no winning booking");
    }

    // Missing endpoints conservatively reserve the entire event day.
    const fullDay = await createBooking(userId, fullDayDate, null, null, "full-day");
    const timed = await createBooking(userId, fullDayDate, "16:00", "17:00", "blocked-by-full-day");
    check("бронь без времени блокирует весь день",
      fullDay.ok && !timed.ok && timed.code === "23P01",
      `full_day=${fullDay.ok}, timed=${timed.ok ? "unexpected success" : timed.code}`);

    const failed = checks.filter((item) => !item.ok);
    console.log(`\nSUMMARY: ${checks.length - failed.length}/${checks.length} passed`);
    if (failed.length) process.exitCode = 1;
  } finally {
    if (venueId) await setup.query("DELETE FROM public.venues WHERE id = $1::uuid", [venueId]).catch(() => {});
    await pool.end().catch(() => {});
    await setup.end().catch(() => {});
  }
}

main().catch((error) => {
  console.error("VENUE BOOKING CONCURRENCY: FAIL", error);
  process.exitCode = 1;
});
