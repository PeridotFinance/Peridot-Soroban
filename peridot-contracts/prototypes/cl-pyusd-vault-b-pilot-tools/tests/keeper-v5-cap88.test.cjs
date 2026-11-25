'use strict';
// CAP-88 (protocol 30, 25 Nov 2026): a ledger's whole-second closeTime may equal the previous ledger's closeTime; it never
// goes backwards, and the sequence still strictly increases. The keeper keys the streak, windows and caches by ledger
// SEQUENCE and uses close times only with non-strict comparisons. These tests run keeper-loop-v5 + keeper-worker-v5 +
// keeper-inspect-v5 on the offline stub with repeatCloseTime (each pair of consecutive ledgers shares one closeTime) and
// the stub's Core time-bounds rule (minTime <= closeTime <= maxTime of the including ledger).
const test = require('node:test');
const assert = require('node:assert/strict');
const {harness} = require('./support/keeper-v5-harness.cjs');
const START = 1000, BASE = 1794920000, DL = BASE + 3600;
const STEPS = {stage_convert: [0, 1], stage_mint: [0, 2], stage_invest: [0, 3], stage_finalise: [0, 5], stage_withdraw: [1, 10], stage_close_convert: [1, 11]};
const schedule = {pollMs: 1000, maxRunSeconds: 240, pendingTimeoutSeconds: 120, maxAttempts: 1};

test('CAP-88 stub: consecutive ledgers share a closeTime, close times never decrease, sequences strictly increase', t => {
  const h = harness(t, {startLedger: START, baseTime: BASE, repeatCloseTime: true});
  let repeats = 0;
  for (let L = START + 1; L < START + 200; L++) {
    const a = h.world.closeTimeOf(L), b = h.world.closeTimeOf(L + 1);
    assert(b >= a, `closeTime went backwards at ${L + 1}`); if (a === b) repeats++;
  }
  assert(repeats >= 90, `expected about one repeat per ledger pair, saw ${repeats}`);
});

async function run(t, method, seed) {
  const [kind, phase] = STEPS[method];
  const h = harness(t, {profile: 'MEASURED', seed, startLedger: START, baseTime: BASE, repeatCloseTime: true, commands: [{id: 5, kind, phase, deadline: DL}]});
  let O = START;
  if (method === 'stage_invest') {
    await h.world.clock.drive(h.base.warmNetworkParameters());
    // The third observation lands in an odd ledger, which shares its closeTime with the second observation's ledger.
    O = h.world.ledgerNow(); if (O % 2 === 0) { await h.world.clock.drive(h.world.clock.sleep(6000)); O = h.world.ledgerNow(); }
    const o = O;
    h.world.mutate(o, s => { s.guard = {observed_ledger: o, healthy_count: 3, inside: true}; });
    assert.equal(h.world.closeTimeOf(o), h.world.closeTimeOf(o - 1), 'fixture: observation ledgers O-1 and O share a closeTime');
  }
  const t0 = h.world.ledgerNow();
  const {result, events} = await h.loop(schedule);
  return {result, events, landed: [...h.world.landed.values()], O, t0, stats: h.world.stats};
}

test('CAP-88 every keeper step prepares, passes its time bounds and lands when consecutive ledgers share a closeTime (6 seeds)', async t => {
  for (const method of Object.keys(STEPS)) {
    for (const seed of [1, 2, 3, 4, 5, 6]) {
      const r = await run(t, method, seed);
      assert.notEqual(r.result.status, 'SAFETY_REFUSAL_OPERATOR_REVIEW_REQUIRED', `${method} seed ${seed}`);
      assert(!r.events.some(e => e.refusalCode === 'STALE_LEDGER_CLOCK'), 'a repeated closeTime is not a stale clock');
      assert.equal(r.stats.expired || 0, 0, 'no transaction sent outside its ledger window');
      assert.equal(r.stats.timeRefused || 0, 0, 'no transaction rejected by its time bounds');
      for (const l of r.landed) assert.equal(l.status, 'SUCCESS');
      const step = r.landed.find(l => l.method === method);
      assert(step, `${method} landed (seed ${seed})`);
      if (method === 'stage_invest') assert(step.ledger >= r.O + 1 && step.ledger <= r.O + 3, 'invest outside [O+1, O+3]');
      else assert(step.ledger - r.t0 <= 5, `${method} took ${step.ledger - r.t0} ledgers`);
    }
  }
});

test('CAP-88 PASS -> invest handoff: three consecutive observations across shared close times count 1,2,3 by sequence; invest lands once', async t => {
  for (const seed of [1, 2, 3, 4, 5, 6, 7, 8]) {
    const h = harness(t, {profile: 'MEASURED', seed, startLedger: START, baseTime: BASE, repeatCloseTime: true, commands: [{id: 5, kind: 0, phase: 3, deadline: DL}]});
    let streaks = 0, O = null, L1 = null;
    const streak = async () => {
      streaks++; const w = h.world; L1 = w.ledgerNow() + 1;
      // Contract counting rule (by sequence): count+1 only when L == observed_ledger + 1.
      for (let k = 0; k < 3; k++) w.mutate(L1 + k, s => { const p = s.guard;
        const c = p && p.inside && L1 + k === p.observed_ledger + 1 ? Math.min(3, p.healthy_count + 1) : 1;
        s.guard = {observed_ledger: L1 + k, healthy_count: c, inside: true}; });
      while (w.ledgerNow() < L1 + 2) await w.clock.sleep(100);
      await w.clock.sleep(300 + 1200 * w.random()); O = L1 + 2; return 'PASS';
    };
    const {events} = await h.loop({pollMs: 1000, maxRunSeconds: 120, pendingTimeoutSeconds: 60, maxAttempts: 1}, {streak});
    const w = h.world, times = [0, 1, 2].map(k => w.closeTimeOf(L1 + k));
    assert(times[0] === times[1] || times[1] === times[2], 'fixture: two of the three observation ledgers share a closeTime');
    assert.equal(w.stateAt(O).guard.healthy_count, 3, 'a repeated closeTime neither stalls nor double-counts the streak');
    const inv = [...w.landed.values()].filter(l => l.method === 'stage_invest');
    assert.equal(inv.length, 1, `exactly one invest (seed ${seed})`); assert.equal(inv[0].status, 'SUCCESS');
    assert(inv[0].ledger - O >= 1 && inv[0].ledger - O <= 3, `invest at O+${inv[0].ledger - O}`);
    assert.equal(streaks, 1); assert.equal(w.stats.expired || 0, 0); assert.equal(w.stats.timeRefused || 0, 0);
    assert(!events.some(e => e.status === 'HALTED_UNKNOWN' || e.refusalCode));
  }
});
