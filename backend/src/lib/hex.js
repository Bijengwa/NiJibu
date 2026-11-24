// Hexagon grid for Tanzania (our own small version of Uber's H3 idea).
//
// The map is cut into hexagons. Each hexagon has an ID like "12:-40".
// To find workers near a customer we take the customer's hexagon plus the rings around it
// and ask the database only for workers in those hexagons. Then we check the real distance.
//
// Why hexagons: all 6 neighbours share an edge and sit at the same distance, so the search area is round, not lopsided.
// Why our own code and not H3: we only cover one country, so we can treat the map as flat.
//
// IMPORTANT: the same maths lives in the database function nj_hex_of() (migration 20240126000000_hex_grid.js),
// which fills the hex_id columns. If you change any number here, add a new migration that changes nj_hex_of()
// the same way. test/hex.test.js checks that both give the same answer.

const SIZE_KM = 1; // hexagon size: centre to corner
// km per degree of longitude at lat -6 (middle of Tanzania) and of latitude. Fixed numbers so JS and SQL match exactly.
const KM_PER_DEG_LNG = 110.71017739239618; // 111.32 * cos(6 deg)
const KM_PER_DEG_LAT = 110.57;
const C_SQRT3_3 = 0.5773502691896257; // sqrt(3) / 3
const C_1_3 = 0.3333333333333333;
const C_2_3 = 0.6666666666666666;
// The flat map is a little off from the real distance (up to about 1.3% at the far south). Add a margin.
const MAP_ERROR = 1.02;

// Round fractional hex coordinates to the hexagon that holds the point.
// Math.floor(v + 0.5) (not Math.round) so the database does exactly the same.
function roundHex(q, r) {
  const s = -q - r;
  let rq = Math.floor(q + 0.5);
  let rr = Math.floor(r + 0.5);
  const rs = Math.floor(s + 0.5);
  const dq = Math.abs(rq - q);
  const dr = Math.abs(rr - r);
  const ds = Math.abs(rs - s);
  if (dq > dr && dq > ds) rq = -rr - rs;
  else if (dr > ds) rr = -rq - rs;
  return [rq + 0, rr + 0]; // + 0 turns -0 into 0
}

// lat/lng -> hexagon ID "q:r"
function hexOf(lat, lng) {
  const x = Number(lng) * KM_PER_DEG_LNG;
  const y = Number(lat) * KM_PER_DEG_LAT;
  const q = (C_SQRT3_3 * x - y * C_1_3) / SIZE_KM;
  const r = (y * C_2_3) / SIZE_KM;
  const [rq, rr] = roundHex(q, r);
  return `${rq}:${rr}`;
}

// The hexagon plus k rings around it. k = 1 -> 7 cells, k = 2 -> 19 cells.
function hexDisk(id, k) {
  const [q, r] = id.split(':').map(Number);
  const out = [];
  for (let dq = -k; dq <= k; dq++) {
    for (let dr = Math.max(-k, -dq - k); dr <= Math.min(k, -dq + k); dr++) out.push(`${q + dq}:${r + dr}`);
  }
  return out;
}

// How many rings are needed so nobody inside radiusKm is missed.
// A worker within radiusKm sits in a hexagon whose centre is at most radiusKm + 2 * SIZE_KM from the customer's
// hexagon centre, and a hexagon k steps away has its centre at least 1.5 * k * SIZE_KM away.
function ringsFor(radiusKm) {
  return Math.ceil((radiusKm * MAP_ERROR + 2 * SIZE_KM) / (1.5 * SIZE_KM));
}

// All hexagon IDs to look in for a search around a point.
function hexesNear(lat, lng, radiusKm) {
  return hexDisk(hexOf(lat, lng), ringsFor(radiusKm));
}

module.exports = { SIZE_KM, hexOf, hexDisk, ringsFor, hexesNear };
