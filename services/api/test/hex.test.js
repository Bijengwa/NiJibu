// Hexagon grid: the JS maths (src/lib/hex.js) and the database function nj_hex_of() must agree,
// and a search must never miss a worker who is inside the radius. Needs the local Postgres + migrations. Run: npm test
require('dotenv').config();

const test = require('node:test');
const assert = require('node:assert/strict');
const db = require('../src/db');
const { hexOf, hexDisk, ringsFor, hexesNear, SIZE_KM } = require('../src/lib/hex');
const { distanceKm } = require('../src/lib/geo');

// Same random numbers every run, so a failure can be repeated.
let seed = 12345;
const rand = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
// Tanzania, roughly
const randomPoint = () => ({ lat: -11.7 + rand() * 10.7, lng: 29.3 + rand() * 11.2 });

test.after(async () => {
  await db.destroy();
});

test('disk sizes: 1, 7, 19 cells', () => {
  assert.equal(hexDisk('0:0', 0).length, 1);
  assert.equal(hexDisk('0:0', 1).length, 7);
  assert.equal(hexDisk('0:0', 2).length, 19);
  assert.equal(new Set(hexDisk('5:-3', 4)).size, 61);
});

test('points close together share a hexagon, far ones do not', () => {
  const a = hexOf(-6.6516, 39.2105); // Tegeta
  assert.equal(hexOf(-6.6516, 39.2106), a); // about 10 m away
  assert.notEqual(hexOf(-6.7924, 39.2083), a); // Kariakoo, far away
  assert.match(a, /^-?\d+:-?\d+$/);
});

test('JS hexOf and SQL nj_hex_of give the same hexagon', async () => {
  const pts = [];
  for (let i = 0; i < 3000; i++) pts.push(randomPoint());
  // Points around Dar at a fine step, so many sit right next to hexagon edges
  for (let i = 0; i < 2000; i++) pts.push({ lat: -6.8 + i * 0.00013, lng: 39.2 + i * 0.000171 });
  const values = pts.map((p) => `(${p.lat}::float8, ${p.lng}::float8)`).join(',');
  const { rows } = await db.raw(`select nj_hex_of(v.lat, v.lng) as h from (values ${values}) as v(lat, lng)`);
  const bad = pts.filter((p, i) => hexOf(p.lat, p.lng) !== rows[i].h);
  assert.equal(bad.length, 0, `mismatch at ${JSON.stringify(bad.slice(0, 3))}`);
});

test('nobody inside the radius is missed', () => {
  for (const radius of [3, 5, 10]) {
    for (let i = 0; i < 4000; i++) {
      const c = randomPoint();
      const cells = new Set(hexesNear(c.lat, c.lng, radius));
      // a worker at a random spot up to the radius away, in a random direction
      const d = radius * Math.sqrt(rand());
      const angle = rand() * 2 * Math.PI;
      const w = { lat: c.lat + (d / 110.57) * Math.sin(angle), lng: c.lng + (d / (111.32 * Math.cos((c.lat * Math.PI) / 180))) * Math.cos(angle) };
      if (distanceKm(c.lat, c.lng, w.lat, w.lng) > radius) continue;
      assert.ok(cells.has(hexOf(w.lat, w.lng)), `missed a worker ${d.toFixed(2)} km away at radius ${radius}`);
    }
  }
});

test('rings needed stay small', () => {
  assert.equal(SIZE_KM, 1);
  assert.deepEqual([3, 5, 10].map(ringsFor), [4, 5, 9]);
  assert.equal(hexesNear(-6.65, 39.21, 10).length, 271);
});

test('hex_id is filled by the database when a worker moves', async () => {
  await db('users').where({ phone: '255799500001' }).del();
  const [u] = await db('users').insert({ phone: '255799500001', name: 'Hex Test', role: 'customer', password_hash: 'x', phone_verified_at: db.fn.now() }).returning('id');
  try {
    const [p] = await db('provider_profiles').insert({ user_id: u.id, lat: -6.6516, lng: 39.2105 }).returning('*');
    assert.equal(p.hex_id, hexOf(-6.6516, 39.2105));
    const [moved] = await db('provider_profiles').where({ id: p.id }).update({ lat: -6.7924, lng: 39.2083 }).returning('*');
    assert.equal(moved.hex_id, hexOf(-6.7924, 39.2083));
  } finally {
    await db('provider_profiles').where({ user_id: u.id }).del();
    await db('users').where({ id: u.id }).del();
  }
});
