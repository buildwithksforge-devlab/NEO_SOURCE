import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { expect, it } from "vitest";

it("moves a guest on the property date while preserving the folio and enforcing room availability", async () => {
  const db = new PGlite();
  const id = (n: number) => `00000000-0000-0000-0000-${String(n).padStart(12, "0")}`;
  const [org, branch, otherBranch, reservation, stay, original, destination, foreignRoom, folio, staff] =
    [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(id);
  try {
    await db.exec(`
      SET TIME ZONE 'Etc/GMT+12';
      CREATE SCHEMA auth;
      CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT '${staff}'::uuid $$;
      CREATE FUNCTION current_org_id() RETURNS uuid LANGUAGE sql AS $$ SELECT '${org}'::uuid $$;
      CREATE FUNCTION has_permission(text,text) RETURNS boolean LANGUAGE sql AS $$ SELECT ($1,$2) = ('pms','rooms.transfer') $$;
      CREATE FUNCTION neo_branch_in_scope(uuid) RETURNS boolean LANGUAGE sql AS $$
        SELECT $1 = '${branch}'::uuid AND current_setting('test.scope', true) = 'on'
      $$;
      CREATE TABLE branches (id uuid, organization_id uuid, timezone text, currency text, created_at timestamptz DEFAULT now());
      CREATE TABLE reservations (id uuid, organization_id uuid, branch_id uuid, room_id uuid,
        adults integer, children integer, group_booking_id uuid, departure_date date, updated_at timestamptz);
      CREATE TABLE stays (id uuid, reservation_id uuid, organization_id uuid, branch_id uuid,
        room_id uuid, status text, expected_departure date, updated_at timestamptz);
      CREATE TABLE rooms (id uuid, organization_id uuid, branch_id uuid, room_type_id uuid,
        room_number text, housekeeping_status text, occupancy_status text, maintenance_status text);
      CREATE TABLE room_assignments (id uuid DEFAULT gen_random_uuid(), organization_id uuid, branch_id uuid,
        reservation_id uuid, stay_id uuid, room_id uuid, start_date date, end_date date CHECK (end_date > start_date),
        previous_room_id uuid, reason text, assignment_type text, assigned_by uuid, status text DEFAULT 'active', updated_at timestamptz);
      CREATE TABLE room_move_history (organization_id uuid, reservation_id uuid, stay_id uuid, from_room_id uuid,
        to_room_id uuid, move_type text, reason text, moved_by uuid);
      CREATE TABLE tasks (organization_id uuid, branch_id uuid, reference text, title text, description text,
        created_by uuid, priority text, status text);
      CREATE TABLE audit_logs (organization_id uuid, branch_id uuid, user_id uuid, user_name text, action text,
        module text, record_id text, previous_value jsonb, new_value jsonb, reason text);
      CREATE TABLE folios (id uuid, stay_id uuid, balance numeric);
      INSERT INTO branches (id,organization_id,timezone) VALUES
        ('${branch}','${org}','Pacific/Kiritimati'), ('${otherBranch}','${org}','UTC');
      CREATE FUNCTION ops_set_room_status(uuid,text,text,text,text,uuid,text) RETURNS jsonb LANGUAGE sql AS $$
        UPDATE rooms SET housekeeping_status = $2, occupancy_status = $7,
          maintenance_status = coalesce($3, maintenance_status)
          WHERE id = $1 AND (current_setting('test.reject_handoff', true) IS DISTINCT FROM 'on' OR $7 <> 'occupied')
          RETURNING jsonb_build_object('ok', true)
      $$;
    `);
    const clockMigration = readFileSync("supabase/migrations/20260822123627_b923c48e-d6c9-4dbd-9cb4-f59666620bd0.sql", "utf8");
    await db.exec(clockMigration.slice(0, clockMigration.indexOf("CREATE OR REPLACE FUNCTION public.neo_recognised_revenue")));
    await db.exec(`
      CREATE FUNCTION pms_available_rooms(uuid,date,date,uuid,integer,integer,uuid)
      RETURNS TABLE(room_id uuid) LANGUAGE sql AS $$
        SELECT id FROM rooms WHERE branch_id = $1 AND room_type_id = $4
          AND $2 = neo_local_today($1) AND $3 = $2 + 1
          AND $5 = 2 AND $6 = 0 AND $7 = '${id(11)}'
          AND housekeeping_status = 'clean' AND occupancy_status = 'vacant'
      $$;
      INSERT INTO reservations VALUES ('${reservation}','${org}','${branch}','${original}',2,0,'${id(11)}',neo_local_today('${branch}'),now());
      INSERT INTO stays VALUES ('${stay}','${reservation}','${org}','${branch}','${original}','in-house',neo_local_today('${branch}')+2,now());
      INSERT INTO rooms VALUES
        ('${original}','${org}','${branch}','${id(12)}','101','occupied','occupied','out-of-order'),
        ('${destination}','${org}','${branch}','${id(12)}','102','dirty','vacant','operational'),
        ('${foreignRoom}','${org}','${otherBranch}','${id(12)}','201','clean','vacant','operational');
      INSERT INTO room_assignments (organization_id,branch_id,reservation_id,stay_id,room_id,start_date,end_date)
      VALUES ('${org}','${branch}','${reservation}','${stay}','${original}',neo_local_today('${branch}')-2,neo_local_today('${branch}'));
      INSERT INTO folios VALUES ('${folio}','${stay}',3800);
    `);
    const oldTransfer = readFileSync("supabase/migrations/20260831045823_d8993219-835b-4244-8912-765e9b835a92.sql", "utf8");
    const transferStart = oldTransfer.indexOf("CREATE OR REPLACE FUNCTION public.pms_transfer_room(");
    const transferEnd = oldTransfer.indexOf("$function$;", transferStart);
    await db.exec(oldTransfer.slice(transferStart, transferEnd + "$function$;".length));
    await db.exec(`
      CREATE ROLE authenticated;
      REVOKE ALL ON FUNCTION pms_transfer_room(uuid,uuid,text,text) FROM PUBLIC;
      GRANT EXECUTE ON FUNCTION pms_transfer_room(uuid,uuid,text,text) TO authenticated;
    `);
    const permissions = () => db.query(`
      SELECT proowner, proacl::text, prosecdef, proconfig FROM pg_proc
      WHERE oid = 'public.pms_transfer_room(uuid,uuid,text,text)'::regprocedure
    `);
    const previousPermissions = (await permissions()).rows;
    const migration = readFileSync("supabase/migrations/20261210200000_align_in_house_room_move_dates.sql", "utf8");
    await db.exec(migration);
    await db.exec(migration);
    expect((await permissions()).rows).toEqual(previousPermissions);

    const move = (room: string | undefined) => db.query("SELECT pms_transfer_room($1,$2,'Fixture room move')", [reservation, room]);
    await expect(move(destination)).rejects.toThrow("outside your access scope");
    await db.exec("SET test.scope = 'on'");
    await expect(move(foreignRoom)).rejects.toThrow("Destination room not found in this property");
    await expect(move(original)).rejects.toThrow("Choose a different destination room");
    await expect(move(destination)).rejects.toThrow("Destination room 102 is no longer available");
    await db.query("UPDATE rooms SET housekeeping_status='clean' WHERE id=$1", [destination]);
    await db.exec("SET test.reject_handoff = 'on'");
    await expect(move(destination)).rejects.toThrow("The room move state changes were not confirmed");
    expect((await db.query("SELECT room_id FROM stays")).rows).toEqual([{ room_id: original }]);
    await db.exec("SET test.reject_handoff = 'off'");
    await move(destination);
    await expect(move(destination)).rejects.toThrow("Choose a different destination room");

    expect((await db.query(`
      SELECT r.room_id AS reservation_room, s.room_id AS stay_room, f.id AS folio_id, f.balance::int,
        previous.end_date = neo_local_today(r.branch_id) AS previous_end_is_local,
        next.start_date = neo_local_today(r.branch_id) AND next.start_date > current_date AS move_starts_locally,
        next.end_date = next.start_date + 1 AS covers_remaining_night,
        old_room.occupancy_status AS original_occupancy, old_room.housekeeping_status AS original_condition,
        old_room.maintenance_status AS original_maintenance,
        new_room.occupancy_status AS destination_occupancy,
        (SELECT count(*)::int FROM room_move_history) AS moves, (SELECT count(*)::int FROM tasks) AS cleaning_tasks
      FROM reservations r JOIN stays s ON s.reservation_id = r.id JOIN folios f ON f.stay_id = s.id
      JOIN room_assignments previous ON previous.reservation_id = r.id AND previous.status = 'moved'
      JOIN room_assignments next ON next.reservation_id = r.id AND next.status = 'active'
      JOIN rooms old_room ON old_room.id = previous.room_id JOIN rooms new_room ON new_room.id = next.room_id
    `)).rows).toEqual([{
      reservation_room: destination, stay_room: destination, folio_id: folio, balance: 3800,
      previous_end_is_local: true, move_starts_locally: true, covers_remaining_night: true,
      original_occupancy: "vacant", original_condition: "dirty", destination_occupancy: "occupied",
      original_maintenance: "out-of-order",
      moves: 1, cleaning_tasks: 1,
    }]);
  } finally {
    await db.close();
  }
}, 30_000);
