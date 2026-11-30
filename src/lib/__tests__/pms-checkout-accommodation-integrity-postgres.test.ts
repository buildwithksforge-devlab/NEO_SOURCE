import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest";

import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";

const ORG =
  "00000000-0000-4000-8000-000000000301";

const BRANCH =
  "00000000-0000-4000-8000-000000000302";

const USER =
  "00000000-0000-4000-8000-000000000303";

const RES =
  "00000000-0000-4000-8000-000000000304";

const STAY =
  "00000000-0000-4000-8000-000000000305";

const FOLIO =
  "00000000-0000-4000-8000-000000000306";

let db:PGlite;

const source=readFileSync(
  "supabase/migrations/20261130130000_pms_checkout_accommodation_integrity.sql",
  "utf8",
);

function extract(
  name:string,
):string {

  const escaped=name.replace(
    /[.*+?^${}()|[\]\\]/g,
    "\\$&",
  );

  const expression=new RegExp(
    `CREATE OR REPLACE FUNCTION\\s+public\\.${escaped}\\([\\s\\S]*?\\$function\\$;`,
  );

  const result=source.match(
    expression,
  )?.[0];

  if(!result){
    throw new Error(
      `Missing function ${name}`
    );
  }

  return result;
}

describe(
  "checkout accommodation financial integrity",
  ()=>{

    beforeAll(async()=>{

      db=new PGlite();

      await db.exec(`
        CREATE ROLE anon;
        CREATE ROLE authenticated;

        CREATE SCHEMA auth;

        CREATE FUNCTION auth.uid()
        RETURNS uuid
        LANGUAGE sql STABLE
        AS $$
          SELECT '${USER}'::uuid
        $$;

        CREATE FUNCTION public.current_org_id()
        RETURNS uuid
        LANGUAGE sql STABLE
        AS $$
          SELECT '${ORG}'::uuid
        $$;

        CREATE FUNCTION public.neo_branch_in_scope(
          p uuid
        )
        RETURNS boolean
        LANGUAGE sql STABLE
        AS $$
          SELECT p='${BRANCH}'::uuid
        $$;

        CREATE FUNCTION public.has_permission(
          m text,
          a text
        )
        RETURNS boolean
        LANGUAGE sql STABLE
        AS $$
          SELECT
            m='pms'
            AND a IN (
              'checkout.perform',
              'departures.edit'
            )
        $$;

        CREATE FUNCTION public.is_org_admin()
        RETURNS boolean
        LANGUAGE sql STABLE
        AS $$
          SELECT false
        $$;

        CREATE TABLE public.reservations(
          id uuid PRIMARY KEY,
          organization_id uuid,
          branch_id uuid,
          arrival_date date,
          departure_date date,
          nightly_rate numeric
        );

        CREATE TABLE public.stays(
          id uuid PRIMARY KEY,
          organization_id uuid,
          branch_id uuid,
          reservation_id uuid,
          status text
        );

        CREATE TABLE public.folios(
          id uuid PRIMARY KEY,
          organization_id uuid,
          branch_id uuid,
          stay_id uuid,
          reservation_id uuid,
          folio_type text
        );

        CREATE TABLE public.folio_lines(
          id uuid PRIMARY KEY
            DEFAULT gen_random_uuid(),
          organization_id uuid,
          branch_id uuid,
          folio_id uuid,
          reservation_id uuid,
          category text,
          line_type text,
          status text,
          operational_date date,
          net_amount numeric
        );
      `);

      await db.exec(
        extract(
          "neo_pms_missing_accommodation"
        )
      );

      await db.exec(
        extract(
          "neo_pms_checkout_accommodation_position"
        )
      );

    });

    afterAll(async()=>{
      await db?.close();
    });

    beforeEach(async()=>{

      await db.exec(`
        TRUNCATE
          public.folio_lines,
          public.folios,
          public.stays,
          public.reservations;
      `);

    });

    async function stay(
      arrival:string,
      departure:string,
      rate:number,
      status="checked-in",
    ){

      await db.query(
        `
        INSERT INTO public.reservations
        VALUES($1,$2,$3,$4,$5,$6)
        `,
        [
          RES,
          ORG,
          BRANCH,
          arrival,
          departure,
          rate,
        ],
      );

      await db.query(
        `
        INSERT INTO public.stays
        VALUES($1,$2,$3,$4,$5)
        `,
        [
          STAY,
          ORG,
          BRANCH,
          RES,
          status,
        ],
      );

      await db.query(
        `
        INSERT INTO public.folios(
          id,
          organization_id,
          branch_id,
          stay_id,
          reservation_id,
          folio_type
        )
        VALUES(
          $1,$2,$3,$4,$5,'guest'
        )
        `,
        [
          FOLIO,
          ORG,
          BRANCH,
          STAY,
          RES,
        ],
      );

    }

    async function night(
      date:string,
      amount:number,
    ){

      await db.query(
        `
        INSERT INTO public.folio_lines(
          organization_id,
          branch_id,
          folio_id,
          reservation_id,
          category,
          line_type,
          status,
          operational_date,
          net_amount
        )
        VALUES(
          $1,$2,$3,$4,
          'accommodation',
          'charge',
          'posted',
          $5,$6
        )
        `,
        [
          ORG,
          BRANCH,
          FOLIO,
          RES,
          date,
          amount,
        ],
      );

    }

    async function position(){

      const result=
        await db.query<{
          result:{
            blocked:boolean;
            reason:string;
            missing_nights:number;
            missing_amount:number;
            future_nights:number;
          };
        }>(
          `
          SELECT
            public.neo_pms_checkout_accommodation_position(
              $1
            ) result
          `,
          [RES],
        );

      return result.rows[0]!.result;
    }


    it(
      "detects missing accommodation for checked-in status",
      async()=>{

        await stay(
          "2026-11-23",
          "2026-11-28",
          19500,
          "checked-in",
        );

        await night(
          "2026-11-23",
          19500,
        );

        const p=
          await position();

        expect(p.blocked)
          .toBe(true);

        expect(p.reason)
          .toBe(
            "missing_consumed_accommodation"
          );

        expect(p.missing_nights)
          .toBe(4);

        expect(
          Number(p.missing_amount)
        ).toBe(78000);

      },
    );


    it(
      "detects missing accommodation for in-house status",
      async()=>{

        await stay(
          "2026-11-23",
          "2026-11-28",
          19500,
          "in-house",
        );

        await night(
          "2026-11-23",
          19500,
        );

        const p=
          await position();

        expect(p.missing_nights)
          .toBe(4);

      },
    );


    it(
      "clears consumed-night blocker after all five nights exist",
      async()=>{

        await stay(
          "2026-11-23",
          "2026-11-28",
          19500,
        );

        for(
          const day of [
            "2026-11-23",
            "2026-11-24",
            "2026-11-25",
            "2026-11-26",
            "2026-11-27",
          ]
        ){
          await night(
            day,
            19500,
          );
        }

        const p=
          await position();

        expect(p.missing_nights)
          .toBe(0);

        expect(
          Number(p.missing_amount)
        ).toBe(0);

      },
    );


    it(
      "hard checkout source contains accommodation guard",
      ()=>{

        expect(source)
          .toContain(
            "neo_pms_checkout_accommodation_position"
          );

        expect(source)
          .toContain(
            "Accommodation integrity must be established before folio"
          );

        expect(source)
          .toContain(
            "pms_check_out(uuid,boolean,text)"
          );

      },
    );


    it(
      "does not treat restaurant posting as accommodation",
      async()=>{

        await stay(
          "2026-11-23",
          "2026-11-28",
          19500,
        );

        await db.query(
          `
          INSERT INTO public.folio_lines(
            organization_id,
            branch_id,
            folio_id,
            reservation_id,
            category,
            line_type,
            status,
            operational_date,
            net_amount
          )
          VALUES(
            $1,$2,$3,$4,
            'restaurant',
            'charge',
            'posted',
            '2026-11-24',
            19500
          )
          `,
          [
            ORG,
            BRANCH,
            FOLIO,
            RES,
          ],
        );

        const p=
          await position();

        expect(p.missing_nights)
          .toBeGreaterThan(0);

      },
    );

  },
);
