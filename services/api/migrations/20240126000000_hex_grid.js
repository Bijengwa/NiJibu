// Hexagon grid (see src/lib/hex.js).
// nj_hex_of(lat, lng) gives the hexagon ID. hex_id columns are GENERATED from lat/lng, so the database keeps them
// right by itself on every insert or update (worker going live, location pings, tests, scripts) and old rows are
// filled when the column is added. No app code has to remember to set it.
//
// The numbers here MUST match src/lib/hex.js. They are written out (not imported) so this migration never changes.

const FN = `
CREATE OR REPLACE FUNCTION nj_hex_of(lat double precision, lng double precision)
RETURNS text LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE AS $$
DECLARE
  x  double precision := lng * 110.71017739239618::double precision;
  y  double precision := lat * 110.57::double precision;
  q  double precision;
  r  double precision;
  s  double precision;
  rq double precision;
  rr double precision;
  rs double precision;
  dq double precision;
  dr double precision;
  ds double precision;
BEGIN
  q := (0.5773502691896257::double precision * x - y * 0.3333333333333333::double precision) / 1::double precision;
  r := (y * 0.6666666666666666::double precision) / 1::double precision;
  s := -q - r;
  rq := floor(q + 0.5);
  rr := floor(r + 0.5);
  rs := floor(s + 0.5);
  dq := abs(rq - q);
  dr := abs(rr - r);
  ds := abs(rs - s);
  IF dq > dr AND dq > ds THEN
    rq := -rr - rs;
  ELSIF dr > ds THEN
    rr := -rq - rs;
  END IF;
  RETURN (rq::bigint)::text || ':' || (rr::bigint)::text;
END
$$;`;

const TABLES = ['provider_profiles', 'requests', 'search_logs', 'search_misses'];

exports.up = async (knex) => {
  await knex.raw(FN);
  for (const t of TABLES) {
    await knex.raw(`ALTER TABLE ?? ADD COLUMN hex_id text GENERATED ALWAYS AS (nj_hex_of(lat, lng)) STORED`, [t]);
    await knex.raw(`CREATE INDEX ?? ON ?? (hex_id)`, [`${t}_hex_id_index`, t]);
  }
};

exports.down = async (knex) => {
  for (const t of TABLES) await knex.raw(`ALTER TABLE ?? DROP COLUMN IF EXISTS hex_id`, [t]);
  await knex.raw('DROP FUNCTION IF EXISTS nj_hex_of(double precision, double precision)');
};
