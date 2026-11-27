'use strict';
const fs = require('fs');
const path = require('path');
/**
 * dme.js - the engine unit's live values, from the DME (0x12) of the real car (the identifiers Live Data
 * shows, DME8FF_R), over the head unit's read-only diagnostic link (the one ethanol.js opens, one queue):
 *
 *   4205  charge pressure before the throttle (abs, 0.078125 hPa)    boost = 4205 - 4201 (bar)
 *   4536  boost control deviation (0.125 hPa, +-4 bar)              target = 4205 + 4536 - 4201
 *   4AB0  charge pressure target (abs, 0.0390625 hPa: up to 2560 hPa, under a tuned engine's full boost)
 *   4201  ambient pressure (0.0390625 hPa)
 *   580F  intake air (0.75 - 48 deg C), Live Data's "Intake air"; without it OBD 01 0F (x - 40), as there
 *   554C  mean knock control retard of the cylinders (0.375 deg CA, half quantisation)
 *   4A49 4A4A 4A4C 4A4D 4A4E 4A4F   ignition angle, cylinders 1-6 (0.1 deg CA)
 *   4B23 4B24 4B25 4B30 4B31 4B32   misfire counters, cylinders 1-6
 *   4650  gearbox oil temperature (0.75 - 48 deg C)
 *   5814  accelerator pedal, normalised (0.01220703 %); without it 480B, the same value, then 5545 (0.025 %),
 *         then OBD 01 5A (relative), 01 49 (its own %: 14.5 at rest, 82 flat out). The car's own pedal signal
 *         (AcceleratorPedal) is no source: its value jumps while the pedal moves
 *
 * The DME gives no knock retard per cylinder, only their mean (554C: MITTELW_ZYLIND_ZWSPAET_KR, the mean of the
 * cylinders' own retards), so that is the number to trust: while it is 0 every cylinder's retard is 0. Each
 * cylinder's own is read from its ignition angle (of one reply, or within KNOCK_SPAN one a request):
 * angle(i) = base + trim(i) - retard(i), so retard(i) = mean(angle) + 554C + trim(i) - angle(i) (the six add up to
 * six times 554C). trim(i), a cylinder's own offset, is learnt while the DME takes nothing, apart at light and at
 * full load (they differ: on the S58 cylinder 6 is ~0.85 deg later at full load only): the mean of the first
 * TRIM_FIRST replies of each, then slowly (TRIM_RATE) along; kept in dataDir/knock-trims.json, so a start of the app
 * goes on from them. Only replies that show a retard pattern count (knock(): the engine burns, the angles held
 * still, none earlier than the base), and a cylinder shows only what its angle shows: in that reply when the six
 * hold no more than the DME's mean allows, else in two replies in a row (the smaller); never more than its own angle says (the owner's rule, 2026-11-27: a red tile, 5 deg, must be true; until
 * then a share of an older moment times the mean now, and two replies' agreement scaled up to six times the mean, showed
 * 6.4 and 5.8 deg where the angles said 1.6 and 3.8). Together never more than six times 554C (scaled down to it, never
 * up). 554C comes in steps of 0.375 deg, so the real mean may be up to KR_HALF more: the bound is six times that, and
 * a cylinder looking earlier than the base by up to KR_HALF is the step, not a mixed reply (all of them moved up by it;
 * else the app showed 2.3 deg where the angle said 3.0, and threw out replies with two cylinders retarded). Through replies that tell nothing (shifts, cuts, coasting) the last ones stay for KNOCK_HOLD_MS; without
 * them, or without the angles, each cylinder shows the mean (retardSure false: drawn dim).
 * Misfires: what each counter grew since the app first read it (a counter that went back started over).
 * The target: 4AB0 ends at 2560 hPa, so from the deviation of the same reply. Which way round the DME
 * counts it (target - actual, the usual, or actual - target) is learnt from 4AB0 while that is in its
 * range; without 4536, 4AB0 (none at its end).
 *
 * BATCH: every value in ONE request (20 identifiers), the next right after the reply. On the car (S58, 2026-11-25) the
 * head unit's link takes one request at a time, about every 200 ms (4.7 a second) whatever its length, and the
 * DME answers 20 identifiers in 30-45 ms: so one request with everything gives every value ~4.5 times a second
 * (before: boost 2.3/s, knock 1.9/s, temperatures every 7-14 s). The pedal (5814) stays in the boost's request,
 * 554C and the angles in one reply, the misfires in every request. A batch the DME refuses (one identifier it hasn't
 * got): the GROUPS below are asked once each, that finds it. It is not given up (the owner's wish, 2026-11-25): the
 * batches go on without it, every RETRY_EVERY-th (about once a second) with it again, and when that one is refused
 * it goes again at once without it, so nothing is lost; meanwhile its last value stays on screen (the pedal's
 * not: a pedal stuck at its last value would keep a pull going; it has its own next sources). Refused
 * MULTI_FAILS times all the same, or no answer to it while a group answers: the GROUPS take over for
 * MULTI_RETRY_MS, then the batch is tried again. ctx.batch === false: the GROUPS only (the tests of them).
 *
 * GROUPS are read on their own: each has its own request, pace and failures, so one that fails leaves the
 * others running. The pedal's 5814 comes along in the boost's request, as often as the boost and at no cost; the
 * group 'pedal' is for a DME without it, and while 5814 answers its turns go to the knock.
 * Requests go by TURNS: half of them the boost (the dial follows it), a quarter the knock, the
 * rest the pedal and the slow values; a turn whose group isn't due passes to the next. During a pull (pulling())
 * PULL_TURNS: more of the knock, the misfire counters every second and read once more right after it, the
 * temperatures only when the link has time left. The link takes one request
 * at a time, so a request gets ASK_MS at most, and a group that
 * got no answer waits (HOLD_MS, doubling up to HOLD_MAX) while the others go on (the link busy, LINK_BUSY: BUSY_MS
 * only, no miss, no quiet time: the request never reached the DME); when the DME answers again
 * they all go at once. A group whose several identifiers are refused in one request: each on its own (one
 * the DME hasn't got is found that way once refused REFUSALS times in a row, a single refusal may be another app's;
 * as in the batch it is not given up: left out of the group's request, asked alone again every GROUP_RETRY_MS, its last
 * value on screen meanwhile); refused that way MULTI_FAILS times while each answers alone, one a
 * request, several tried again after MULTI_RETRY_MS. No answer at all for QUIET_AFTER requests (asleep,
 * engine off): one request every QUIET_MS until it answers.
 * Below -45 deg C a temperature counts as no data (an unset sensor reads -48). Only while live() (the
 * car's own data, not the demo). Values older than their group's `stale` count as none, but while no request gets
 * through (no answer or the link busy, e.g. BMW's own scan of the car: ~12 s) the last ones stay, for LINK_HOLD_MS
 * at most (values().old: drawn dim), as one the DME refuses does; never a pedal.
 *
 *   const dme = new Dme(ctx, () => !car.data().demo, () => eth._link());
 *   dme.values() -> { boost, target, iat, gearbox, pedal, pedalFrom, kr, angle[6], retard[6], retardSure, misfire[6],
 *                     old: { boost, target, iat, gearbox, kr, misfire[6] } } (bar / deg C / % / deg; null: none; old: true for a
 *                     value the DME refuses now, or not read while the link is down, shown with its last reading)
 *   dme.linked   -> the diagnostic link has been there (on a car, always; not in the emulator)
 *   dme.pulling(on)  a pull is running or not (pulls.js)
 *   dme.state()  -> { mode: 'batch' | 'groups', batch (identifiers in it), multi, rate, absent: ['580F', ...], said,
 *                     groups: [{ name, age, misses, why }] (the batch alone while it runs) }  (the tests)
 */
const DME = 0x12;
const ASK_MS = 1000;                     // a request not answered after this is missed
const GROUP_RETRY_MS = 1000;             // the groups: one the DME refused, asked alone again this often (the batch: RETRY_EVERY)
const REFUSALS = 2;
const GONE = [0x11, 0x12, 0x31, 0x33, 0x7E, 0x7F];      // refusals that say it isn't there (not: busy, conditions)
const HOLD_MS = 250;
const HOLD_MAX = 5000;
// the head unit's link turns the app away (another tester on it, BMW's own scan of the car: ~5.5 s a request of it): the
// request never reached the DME, so it is no miss and brings no quiet time, only this pause, then again
const LINK_BUSY = /TEMPORARILY_NOT_ACCEPTED|BUSY/;   // the transport's verdicts (not the DME's own 'busy', NRC 21)
const BUSY_MS = 300;
const LINK_HOLD_MS = 60000;              // nothing gets through: the last values stay on screen (dim) this long at most
const QUIET_AFTER = 10;
const QUIET_MS = 2000;
const OBD_IAT = 0x0F;                    // OBD-II PID: intake air, while the DME gives no 580F
const OBD_AFTER = 10000;                 // 580F not read for this long: OBD alongside
const OBD_EVERY = 500;
const OBD_HOLD = 5000;                   // OBD didn't give it: asked again after this
const OBD_STALE = 30000;
const MULTI_FAILS = 3;
const MULTI_RETRY_MS = 30000;
const KNOCK_SPAN = 1000;                 // ms: the angles and the mean retard count as one moment within this
const KNOCK_NONE = 0.1;                  // deg: a mean retard under this is none (554C's step is 0.375)
const TRIM_RATE = 0.05;                  // how fast a cylinder's own offset follows, per reply
const TRIM_FIRST = 20;                   // replies: a band's offsets are their mean till then, then TRIM_RATE
const TRIM_SAVE_MS = 30000;              // the learnt offsets written to the file at most this often
const TRIM_MAX = 5;                      // deg: an offset from the file beyond this is no offset (a broken file)
const TRIM_HEAVY = 0.8;                  // bar: from this boost the offsets of full load are learnt and used (light ones below)
const KNOCK_STEADY_MS = 700;             // ms: the angles of the reply before at most this old, or they can't be compared
const KNOCK_JUMP = 2.5;                  // deg: the angles' mean moved more than this since the reply before: a change (shift, cut)
const KNOCK_EARLY = 1.0;                 // deg: cylinders together earlier than the base by more than this: no retard pattern
const SHARE_MIN = 0.3;                   // deg: less retard than this in two replies says nothing about who has it
const KR_HALF = 0.1875;                  // deg: half of 554C's step (0.375): the DME's real mean may be this much more
const KNOCK_HOLD_MS = 3000;              // ms: the cylinders' last confirmed retards stay this long through replies that tell nothing
const FIRING_PEDAL = 5, FIRING_BOOST = 0.1;     // % / bar: the engine burns (not coasting): the angles tell the retard
const CYL = 6;
const ANGLES = [0x4A49, 0x4A4A, 0x4A4C, 0x4A4D, 0x4A4E, 0x4A4F];
const MISFIRES = [0x4B23, 0x4B24, 0x4B25, 0x4B30, 0x4B31, 0x4B32];
const PEDALS = [0x5814, 0x480B, 0x5545];
const PEDAL_STALE = 6000;                // the pedal is read about once a second in a pull, less on a slow link
const OBD_PEDALS = [
    { pid: 0x5A, v: (x) => x / 2.55 },
    { pid: 0x49, v: (x) => Math.max(0, Math.min(100, (x / 2.55 - 14.5) * 100 / (82 - 14.5))) },
];
// what each identifier's reply holds: data bytes and the value
const u16 = (b) => (b[0] << 8) | b[1];
const s16 = (b) => (u16(b) >= 0x8000 ? u16(b) - 0x10000 : u16(b));
const DIDS = {
    0x4205: { len: 2, v: (b) => u16(b) * 0.078125 },
    0x4AB0: { len: 2, v: (b) => (u16(b) >= 0xFFF0 ? null : u16(b) * 0.0390625) },      // at its end: over 2560 hPa
    0x4536: { len: 2, v: (b) => s16(b) * 0.125 },
    0x4201: { len: 2, v: (b) => u16(b) * 0.0390625 },
    0x580F: { len: 1, v: (b) => b[0] * 0.75 - 48 },
    0x4650: { len: 1, v: (b) => b[0] * 0.75 - 48 },
    0x554C: { len: 1, v: (b) => (b[0] >= 0x80 ? b[0] - 0x100 : b[0]) * 0.375 },
};
ANGLES.forEach((d) => { DIDS[d] = { len: 2, v: (b) => s16(b) * 0.1 }; });
MISFIRES.forEach((d) => { DIDS[d] = { len: 2, v: u16 }; });
[0x5814, 0x480B].forEach((d) => { DIDS[d] = { len: 2, v: (b) => s16(b) * 0.01220703 }; });
DIDS[0x5545] = { len: 2, v: (b) => u16(b) * 0.025 };
// what belongs to one moment stays in one request (boost and its deviation; the cylinders' knock); what changes
// slowly is read slowly and stays on screen through a gap
const GROUPS = [
    { name: 'boost', every: 100, stale: 2500, ids: [0x4205, 0x4536, 0x4AB0, 0x5814] },
    { name: 'knock', every: 100, stale: 2500, ids: [0x554C].concat(ANGLES) },
    { name: 'pedal', every: 200, stale: PEDAL_STALE, ids: [0x480B, 0x5545] },
    { name: 'intake', every: 2000, stale: 30000, ids: [0x580F] },
    { name: 'gearbox', every: 5000, stale: 30000, ids: [0x4650] },
    { name: 'ambient', every: 10000, stale: 60000, ids: [0x4201] },
    { name: 'misfire', every: 5000, pullEvery: 1000, stale: 20000, ids: MISFIRES },
];
// whose turn each request is; 'slow': the most overdue of the groups not named here
// everything in one request (BATCH above): the boost with its pedal first, the knock's mean with the angles, then the slow ones
const BATCH = [0x4205, 0x4536, 0x5814, 0x554C].concat(ANGLES, [0x580F, 0x4650, 0x4201, 0x4AB0], MISFIRES);
const BATCH_PROBE = 5;                   // the batch unanswered this many times in a row: does a group alone get an answer?
const RETRY_EVERY = 5;                   // an identifier the DME refused: in every 5th batch again (about once a second)
const TURNS = ['boost', 'knock', 'boost', 'pedal', 'boost', 'knock', 'boost', 'slow', 'boost', 'knock', 'boost', 'pedal'];
const PULL_TURNS = ['boost', 'knock', 'boost', 'knock', 'boost', 'misfire', 'boost', 'knock', 'boost', 'knock', 'boost', 'pedal'];
const STALE = {};
GROUPS.forEach((g) => g.ids.forEach((d) => { STALE[d] = g.stale; }));
STALE[0x5814] = PEDAL_STALE;
const hex4 = (d) => ('000' + d.toString(16).toUpperCase()).slice(-4);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** A positive reply 62 <DID> <data> <DID> <data> ... of the identifiers asked: { did: data bytes }, or null. */
function split(u, asked) {
    if (!u || u[0] !== 0x62) return null;
    const out = {};
    let i = 1;
    while (i < u.length) {
        const did = (u[i] << 8) | u[i + 1], def = DIDS[did];
        if (!def || asked.indexOf(did) < 0 || i + 2 + def.len > u.length) return null;
        out[did] = u.slice(i + 2, i + 2 + def.len);
        i += 2 + def.len;
    }
    return out;
}

class Dme {
    /** link() -> a promise of the read-only diagnostic link (kit/readonly-diag.js), shared with ethanol.js */
    constructor(ctx, live, link) {
        this.log = ctx.log; this.live = live; this.link = link;
        this.raw = {};                   // did -> { v, t }
        this.absent = {};                // did -> left out at (ms)
        this.refused = {};               // did -> refusals in a row
        this.groups = GROUPS.map((g) => Object.assign({ at: 0, hold: 0, misses: 0, why: '', okAt: 0, multi: null, multiFails: 0, multiAt: 0 }, g));
        this.batch = ctx.batch !== false;   // everything in one request (false: the groups only)
        this.batchG = { name: 'batch', ids: BATCH.slice(), at: 0, hold: 0, misses: 0, why: '', okAt: 0, refusals: 0 };
        this.batchOff = 0;               // the groups have taken over until then (ms)
        this.batchN = 0;                 // batches since one was refused: every RETRY_EVERY-th asks the refused ones again
        this.missed = 0;                 // requests in a row without an answer, of any group
        this.downAt = 0;                 // since when no request gets through (0: the last one did)
        this.askedAt = 0; this.asked = null;     // when the last request went, and its group
        this.turn = 0;                   // the next of TURNS
        this.pull = false;
        this.mfBase = new Array(CYL).fill(null);
        this.devSign = 1;                // 4536 = target - actual (1) or actual - target (-1)
        this.trim = { light: null, heavy: null };   // each cylinder's own angle offset (deg), at light and at full load
        this.trimN = { light: 0, heavy: 0 };         // replies each was learnt from
        this.trimFile = ctx.dataDir ? path.join(ctx.dataDir, 'knock-trims.json') : null;
        this.trimSavedAt = 0; this.trimDirty = false;
        this.loadTrims();
        this.knockPrev = null;           // the reply before: { t, mean (deg), r (each one's retard, or null: no pattern) }
        this.cylR = null;                // each cylinder's retard its angle showed in two replies in a row: { r: [deg >= 0], t }
        this.obd = null; this.obdAt = 0; // intake air from OBD: { v, t }, not asked before (ms)
        this.obdPedal = null; this.obdPedalAt = 0; this.obdPedalI = 0;   // the pedal from OBD: { v, t, from }, the PID to ask
        this.linked = false;
        this.reads = 0; this.rateT = Date.now(); this.rate = 0;
        this.said = '';
        this.stopped = false;
        if (!ctx.noLoop) this.loop();
    }

    stop() { this.stopped = true; }

    /** The offsets learnt before (the file), if they look right. */
    loadTrims() {
        if (!this.trimFile) return;
        try {
            const j = JSON.parse(fs.readFileSync(this.trimFile, 'utf8'));
            ['light', 'heavy'].forEach((b) => {
                const a = j[b], n = j.n && j.n[b];
                if (!Array.isArray(a) || a.length !== CYL || !a.every((x) => typeof x === 'number' && isFinite(x) && Math.abs(x) <= TRIM_MAX)) return;
                this.trim[b] = a.slice(); this.trimN[b] = typeof n === 'number' && n > 0 ? n : TRIM_FIRST;
            });
            this.log.info('dme: knock offsets from the last drives (light ' + this.trimN.light + ', full load ' + this.trimN.heavy + ' replies)');
        } catch (e) { /* none yet */ }
    }

    /** The learnt offsets to the file (now and then, not every reply). */
    saveTrims(now) {
        if (!this.trimFile || !this.trimDirty || now - this.trimSavedAt < TRIM_SAVE_MS) return;
        this.trimSavedAt = now; this.trimDirty = false;
        const r = (a) => a && a.map((x) => Math.round(x * 1000) / 1000);
        const text = JSON.stringify({ light: r(this.trim.light), heavy: r(this.trim.heavy), n: this.trimN, t: now });
        fs.writeFile(this.trimFile, text, (e) => { if (e) this.log.warn('dme: knock offsets: ' + e.message); });
    }

    /** Several identifiers a request: true, false (a group reads one a request), null (not known yet). */
    get multi() {
        const m = this.groups.filter((g) => g.ids.length > 1).map((g) => g.multi);
        return m.indexOf(false) >= 0 ? false : m.indexOf(true) >= 0 ? true : null;
    }

    /** Log what happens once per change (not every poll). */
    note(s) {
        if (s === this.said) return;
        this.said = s; this.log.info('dme: ' + s);
    }

    async loop() {
        while (!this.stopped) {
            let wait = 500;
            try { wait = await this.tick(); } catch (e) { this.note('error: ' + (e && e.message || e)); }
            await sleep(wait);
        }
    }

    /** Ask the group most overdue; returns how long to wait before the next. */
    async tick() {
        if (!this.live()) return 500;
        const link = await this.link();
        if (!link.available) { this.note('waiting for the diagnostic link'); return 1000; }
        this.linked = true;
        const now = Date.now();
        if (this.missed >= QUIET_AFTER && now - this.askedAt < QUIET_MS) return QUIET_MS - (now - this.askedAt);
        if (this.batching(now)) {
            const b = this.batchG;
            if (b.hold > now) return Math.min(500, b.hold - now);
            b.at = now; this.askedAt = now; this.asked = b;
            await this.askBatch(link);
            // OBD only for what the DME doesn't give (each asks itself whether it is needed), and only when the batch was answered
            if (b.okAt >= now) { await this.askObd(link); await this.askObdPedal(link); }
        } else {
            const { g, due, turn } = this.next(now);
            if (due > now) return Math.min(500, due - now);
            g.at = now; this.askedAt = now; this.asked = g; this.turn = turn;
            await this.ask(link, g);
            if (g.name === 'intake') await this.askObd(link);
            if (g.name === 'pedal') await this.askObdPedal(link);
        }
        if (now - this.rateT >= 2000) { this.rate = this.reads * 1000 / (now - this.rateT); this.reads = 0; this.rateT = now; }
        return 0;
    }

    /** A pull started or ended: its own turns while it runs; when it ends the misfire counters are read next. */
    pulling(on) {
        if (on === this.pull) return;
        this.pull = on;
        this.turn = on ? 0 : TURNS.indexOf('slow');
        if (!on) this.groups.find((g) => g.name === 'misfire').at = 0;
    }

    /** The group to ask next, when it is due and the turn after it: the next turn with a group due, else the group due soonest. */
    next(now) {
        const turns = this.pull ? PULL_TURNS : TURNS;
        const at = (x) => Math.max(x.at + (this.pull && x.pullEvery || x.every), x.hold);
        const soonest = (list) => list.reduce((a, x) => (at(x) < at(a) ? x : a));
        const of = (turn) => soonest(this.groups.filter((x) => (turn === 'slow' ? TURNS.indexOf(x.name) < 0 : x.name === turn)));
        const pedalRead = this.get(0x5814, now) !== null;
        for (let i = 0; i < turns.length; i++) {
            const k = (this.turn + i) % turns.length, g = of(turns[k] === 'pedal' && pedalRead ? 'knock' : turns[k]);
            if (at(g) <= now) return { g, due: at(g), turn: (k + 1) % turns.length };
        }
        const g = soonest(this.groups.filter((x) => !(pedalRead && x.name === 'pedal')));
        return { g, due: at(g), turn: this.turn };
    }

    /** A reply, or null without one (why: this.why). */
    async read(link, ids) {
        this.why = 'no answer';
        try { return await link.readMany(DME, ids, ASK_MS); } catch (e) { this.why = String(e && e.message || e); return null; }
    }

    /** This group got nothing: it waits, the others go on. */
    fail(g, why) {
        if (!this.downAt) this.downAt = Date.now();
        if (LINK_BUSY.test(why)) {
            if (g.why !== why) this.note(g.name + ': ' + why);
            g.why = why; g.hold = Date.now() + BUSY_MS;
            return;
        }
        g.misses++; g.why = why; this.missed++;
        g.hold = Date.now() + Math.min(HOLD_MAX, HOLD_MS * Math.pow(2, g.misses - 1));
        if (g.misses === 1) this.note(g.name + ': ' + why);
        if (this.missed === QUIET_AFTER) this.note('the DME does not answer');
    }

    ok(g) {
        if (this.missed >= 2) this.groups.forEach((x) => { x.hold = 0; });       // it answers again: all of them now
        this.missed = 0;
        g.misses = 0; g.hold = 0; g.why = ''; g.okAt = Date.now();
    }

    async ask(link, g) {
        const now = Date.now(), out = g.ids.filter((d) => this.absent[d] !== undefined);
        // the ones the DME refused: each alone again about once a second; one that answers is back in the request
        if (out.length && now - Math.max(g.retryAt || 0, ...out.map((d) => this.absent[d])) >= GROUP_RETRY_MS) {
            g.retryAt = now;
            for (const d of out) {
                const u = await this.read(link, [d]);
                if (!u) { this.fail(g, this.why); return; }
                const p = split(u, [d]);
                if (p) this.store(p);
            }
        }
        const ids = g.ids.filter((d) => this.absent[d] === undefined);
        if (!ids.length) return;
        if (ids.length > 1 && (g.multi !== false || now - g.multiAt >= MULTI_RETRY_MS)) {
            const u = await this.read(link, ids);
            if (!u) { this.fail(g, this.why); return; }
            const parts = split(u, ids);
            if (parts) {
                g.multi = true; g.multiFails = 0;
                this.store(parts);
                this.ok(g);
                return;
            }
            // refused or not understood: each on its own this time (that finds one the DME doesn't have)
            const alone = await this.each(link, g, ids);
            if (alone && ++g.multiFails >= MULTI_FAILS) { g.multi = false; g.multiAt = Date.now(); this.note(g.name + ': one identifier a request'); }
            return;
        }
        await this.each(link, g, ids);
    }

    /** The batch runs now (not the groups: ctx.batch false, or they have taken over for a while). */
    batching(now) { return this.batch && now >= this.batchOff; }

    /** The batch's identifiers: all of BATCH, or (all false) without the ones the DME refused, then 5814's next pedal. */
    batchIds(all) {
        const refused = (d) => this.absent[d] !== undefined;
        const ids = BATCH.filter((d) => all || !refused(d));
        if (!all && refused(0x5814)) { const p = PEDALS.find((d) => !refused(d)); if (p) ids.splice(2, 0, p); }
        return ids;
    }

    /** The groups take over for MULTI_RETRY_MS, then the batch is tried again. */
    groupsFor(why) {
        this.batchOff = Date.now() + MULTI_RETRY_MS;
        this.batchG.refusals = 0;
        this.note('the groups for ' + MULTI_RETRY_MS / 1000 + ' s: ' + why);
    }

    /** Every value in one request (BATCH). */
    async askBatch(link) {
        const b = this.batchG, now = Date.now(), refused = Object.keys(this.absent).length > 0;
        const retry = refused && ++this.batchN % RETRY_EVERY === 0;
        let ids = this.batchIds(retry);
        b.ids = ids;
        if (!ids.length) return;
        let u = await this.read(link, ids);
        if (u && retry && !split(u, ids) && !(u[0] === 0x7F && (u[2] === 0x21 || u[2] === 0x22))) {
            // the ones refused before still are: the same request again without them, at once (nothing is lost)
            ids = this.batchIds(false);
            b.ids = ids;
            u = await this.read(link, ids);
        }
        if (!u) {
            this.fail(b, this.why);
            // no answer again and again: the batch, or the link? A group alone tells (it answers: the batch is too much)
            if (b.misses % BATCH_PROBE === 0) {
                const g = this.groups[0];
                await this.ask(link, g);
                if (g.okAt >= now) this.groupsFor('the batch gets no answer, a group does');
            }
            return;
        }
        const parts = split(u, ids);
        if (parts) { this.store(parts); this.ok(b); b.refusals = 0; return; }
        if (u[0] === 0x7F && (u[2] === 0x21 || u[2] === 0x22)) { this.fail(b, 'busy'); return; }      // busy, conditions: no refusal
        // refused (one it hasn't got, too long: 13, 14), or not understood: each group once finds the identifier the DME
        // hasn't got (each on its own if theirs refuse)
        for (const g of this.groups) await this.ask(link, g);
        if (++b.refusals >= MULTI_FAILS) this.groupsFor('the DME refuses the batch');
    }

    /** Intake air from OBD, every OBD_EVERY while 580F isn't read. */
    async askObd(link) {
        const now = Date.now();
        if (this.intake(now, OBD_AFTER) !== null || now < this.obdAt) return;
        this.obdAt = now + OBD_EVERY;
        const x = await this.obdByte(link, OBD_IAT);
        if (x !== null) this.obd = { v: x - 40, t: Date.now() };
        else this.obdAt = Date.now() + OBD_HOLD;
    }

    /** The pedal from OBD, while the DME gives none of PEDALS: the first PID that answers. */
    async askObdPedal(link) {
        const now = Date.now();
        if (now < this.obdPedalAt || PEDALS.some((d) => this.get(d, now))) return;
        const o = OBD_PEDALS[this.obdPedalI];
        this.obdPedalAt = now + OBD_EVERY;
        const x = await this.obdByte(link, o.pid);
        if (x !== null) { this.obdPedal = { v: o.v(x), t: Date.now(), from: 'OBD ' + o.pid.toString(16).toUpperCase() }; return; }
        this.obdPedalI = (this.obdPedalI + 1) % OBD_PEDALS.length;
        if (!this.obdPedalI) this.obdPedalAt = Date.now() + OBD_HOLD;
    }

    /** One OBD-II PID's first data byte, or null. */
    async obdByte(link, pid) {
        try {
            const u = await link.physical(DME, 0x01, [pid], ASK_MS, (r) => (r[0] === 0x41 && r[1] === pid) || (r[0] === 0x7F && r[1] === 0x01));
            return u && u[0] === 0x41 && u[1] === pid && u.length >= 3 ? u[2] : null;
        } catch (e) { return null; }
    }

    /** Each identifier in a request of its own, until one gets no answer; true when every one answered. */
    async each(link, g, ids) {
        let all = true;
        for (const d of ids) {
            const u = await this.read(link, [d]);
            if (!u) { this.fail(g, this.why); return false; }
            const parts = split(u, [d]);
            if (parts) { this.store(parts); continue; }
            all = false;
            if (u[0] !== 0x7F) continue;
            if (GONE.indexOf(u[2]) < 0) { this.fail(g, 'busy'); return false; }
            this.refused[d] = (this.refused[d] || 0) + 1;
            if (this.refused[d] >= REFUSALS) { this.absent[d] = Date.now(); this.note('the DME refused ' + hex4(d)); }
        }
        this.ok(g);
        return all;
    }

    store(parts) {
        const t = Date.now();
        this.downAt = 0;
        Object.keys(parts).forEach((k) => { this.raw[k] = { v: DIDS[k].v(parts[k]), t }; delete this.absent[k]; delete this.refused[k]; this.reads++; });
        // misfire counters: the first read is where they start from
        MISFIRES.forEach((d, i) => {
            const r = this.raw[d];
            if (r && r.t === t && (this.mfBase[i] === null || r.v < this.mfBase[i])) this.mfBase[i] = this.mfBase[i] === null ? r.v : 0;
        });
        if ([0x554C].concat(ANGLES).some((d) => parts[d] !== undefined)) this.knock(t);
        if (this.said !== 'reading') this.note('reading');
    }

    /** A value read within its group's stale time, or null; with the time it was read. */
    get(did, now) {
        const r = this.raw[did];
        if (!r) return null;
        if (now - r.t < STALE[did]) return r;
        // one the DME refuses (asked again about once a second) keeps its last value (values().old tells), and so do they
        // all while nothing gets through; never a pedal
        return PEDALS.indexOf(+did) < 0 && now - r.t < this.keep(did) ? r : null;
    }

    /** How long a value read at all stays on screen: its stale time; refused: for good; the link down: LINK_HOLD_MS. */
    keep(did) {
        if (this.absent[did] !== undefined) return Infinity;
        return this.downAt ? Math.max(STALE[did], LINK_HOLD_MS) : STALE[did];
    }

    /** Intake air from 580F read within `age` ms, or null. */
    intake(now, age) {
        const r = this.raw[0x580F];
        return r && now - r.t < age && r.v >= -45 ? r.v : null;
    }

    /**
     * A reply with the mean retard or the angles (stored at t): who has the retard. A cylinder's angle is updated as it
     * fires, so while the angles change fast (a shift, a cut, the pedal let off) one reply mixes old and new ones and
     * tells nothing: the last confirmed retards stay. Coasting tells nothing either (the DME keeps its retard, the angles are all
     * alike). Learnt only while the engine burns: the offsets while the DME takes nothing and the angles' mean held
     * still; with retard, each cylinder's from its angle when none is earlier than the base, and only the part this
     * reply and the one before agree on (a real retard lasts seconds, a mix one reply).
     */
    knock(t) {
        const kr = this.raw[0x554C], as = ANGLES.map((d) => this.raw[d]);
        if (!kr || !as.every((a) => a && Math.abs(a.t - kr.t) <= KNOCK_SPAN)) return;
        const k = Math.abs(kr.v), mean = as.reduce((x, a) => x + a.v, 0) / CYL;
        const p = this.get(0x4205, t), amb = this.get(0x4201, t), boost = p && amb ? (p.v - amb.v) / 1000 : null;
        const pd = PEDALS.map((d) => this.get(d, t)).find((x) => x && x.v >= -2 && x.v <= 102);
        // by the pedal (the boost stays up for a second once it is let off); by the boost only without a pedal value
        const burns = pd ? pd.v >= FIRING_PEDAL : boost !== null && boost > FIRING_BOOST;
        const prev = this.knockPrev, recent = !!prev && t - prev.t <= KNOCK_STEADY_MS;
        const jump = recent && Math.abs(mean - prev.mean) > KNOCK_JUMP;
        const band = boost !== null && boost >= TRIM_HEAVY ? 'heavy' : 'light';
        this.knockPrev = { t, mean, r: null };
        if (k < KNOCK_NONE) {
            this.cylR = null;
            const tr = this.trim[band];
            if (burns && recent && !jump) {
                // the mean of the first TRIM_FIRST (no single reply decides), then slowly along
                const n = ++this.trimN[band], rate = Math.max(TRIM_RATE, 1 / n);
                this.trim[band] = as.map((a, i) => { const d = a.v - mean; return tr ? tr[i] + (d - tr[i]) * rate : d; });
                this.trimDirty = true; this.saveTrims(t);
            }
            return;
        }
        if (!burns || jump) return;
        const tr = this.trim[band] || this.trim.light;
        let r = as.map((a, i) => mean + k + (tr ? tr[i] : 0) - a.v);
        // the earliest one below the base by no more than 554C's half step: that is the step (the real mean a bit more)
        const lo = Math.min(...r);
        if (lo < 0) { const up = Math.min(-lo, KR_HALF); r = r.map((x) => x + up); }
        if (r.reduce((x, y) => x + Math.max(0, -y), 0) > KNOCK_EARLY) return;
        const cur = this.knockPrev.r = r.map((x) => Math.max(0, x)), sum = cur.reduce((x, y) => x + y, 0);
        // one reply is enough when it holds no more retard than the DME's own mean allows (a mix of old and new angles
        // shows more, or cylinders earlier than the base: out above); so a retard seen in one reply between a reply
        // from before it and a shift is not lost (10:40:51 on 2026-11-27: 2.9 deg on cylinder 2, then shown 0.4)
        if (sum >= SHARE_MIN && sum <= CYL * (k + KR_HALF) + KNOCK_EARLY) { this.cylR = { r: cur, t }; return; }
        if (!recent || !prev.r) return;
        const both = cur.map((x, i) => Math.min(x, prev.r[i]));
        if (both.reduce((x, y) => x + y, 0) >= SHARE_MIN) this.cylR = { r: both, t };
    }

    /**
     * Each cylinder's retard (deg, 0 or less) with the DME's mean retard kr: what its angle confirmed (knock()), scaled
     * down to six times kr (+ its half step) when they add up to more (the retard going back), never up; evenly (sure false) while
     * none is confirmed within KNOCK_HOLD_MS, or the angles are not read now (`angles` false).
     */
    cylinders(kr, now, angles) {
        const deg = (r) => { const x = Math.round(r * 10) / 10; return x ? -x : 0; };
        if (kr < KNOCK_NONE) return { r: new Array(CYL).fill(0), sure: true };
        const c = this.cylR;
        if (!c || !angles || now - c.t > KNOCK_HOLD_MS) return { r: new Array(CYL).fill(deg(kr)), sure: false };
        const most = CYL * (kr + KR_HALF), sum = c.r.reduce((x, y) => x + y, 0), f = sum > most ? most / sum : 1;
        return { r: c.r.map((x) => deg(x * f)), sure: true };
    }

    values() {
        const now = Date.now(), v = (d) => { const r = this.get(d, now); return r ? r.v : null; };
        const temp = (d) => { const c = v(d); return c !== null && c >= -45 ? c : null; };
        const amb = v(0x4201), p = v(0x4205), dev = v(0x4536), s = v(0x4AB0);
        // which way the deviation counts: from 4AB0 when that is in its range and fits one way only
        if (p !== null && dev !== null && s !== null && Math.abs(dev) > 30) {
            const e1 = Math.abs(s - p - dev), e2 = Math.abs(s - p + dev);
            if (Math.min(e1, e2) < 30 && Math.max(e1, e2) > 60) this.devSign = e1 < e2 ? 1 : -1;
        }
        const goal = p !== null && dev !== null ? p + this.devSign * dev : s;
        // intake air: 580F just read, else OBD, else the last 580F while it counts
        const fresh = this.intake(now, OBD_AFTER), obd = this.obd && now - this.obd.t < OBD_STALE ? this.obd.v : null;
        const did = PEDALS.find((d) => { const x = v(d); return x !== null && x >= -2 && x <= 102; });
        const op = this.obdPedal && now - this.obdPedal.t < PEDAL_STALE ? this.obdPedal : null;
        const out = {
            pedal: did !== undefined ? Math.max(0, Math.min(100, v(did))) : op ? op.v : null,
            pedalFrom: did !== undefined ? hex4(did) : op ? op.from : null,
            boost: amb !== null && p !== null ? (p - amb) / 1000 : null,
            target: amb !== null && goal !== null ? (goal - amb) / 1000 : null,
            iat: fresh !== null ? fresh : obd !== null ? obd : this.intake(now, this.keep(0x580F)),
            gearbox: temp(0x4650),
            kr: null, angle: ANGLES.map(v), retard: new Array(CYL).fill(null), retardSure: true, misfire: new Array(CYL).fill(null),
        };
        const kr = this.get(0x554C, now);
        if (kr) {
            out.kr = kr.v ? -Math.abs(kr.v) : 0;
            const s = this.cylinders(Math.abs(kr.v), now, ANGLES.every((d) => this.get(d, now)));
            out.retard = s.r; out.retardSure = s.sure;
        }
        MISFIRES.forEach((d, i) => { const c = v(d); if (c !== null) out.misfire[i] = c - this.mfBase[i]; });
        // old: a value shown from a read older than its stale time (one the DME refuses keeps its last): the screen dims it
        const held = (d) => { const r = this.raw[d]; return !!r && now - r.t >= STALE[d]; };
        out.old = {
            boost: out.boost !== null && (held(0x4205) || held(0x4201)),
            target: out.target !== null && (held(0x4201) || (p !== null && dev !== null ? held(0x4205) || held(0x4536) : held(0x4AB0))),
            iat: out.iat !== null && fresh === null && obd === null && held(0x580F),
            gearbox: out.gearbox !== null && held(0x4650),
            kr: out.kr !== null && held(0x554C),
            misfire: MISFIRES.map((d, i) => out.misfire[i] !== null && held(d)),
        };
        return out;
    }

    /** How the values are read now (the tests). */
    state() {
        const now = Date.now();
        const batching = this.batching(now);
        return {
            mode: batching ? 'batch' : 'groups', batch: this.batchG.ids.length,
            multi: this.multi, rate: this.rate, said: this.said,
            absent: Object.keys(this.absent).map((d) => hex4(+d)),
            groups: (batching ? [this.batchG] : this.groups).map((g) => ({ name: g.name, age: g.okAt ? now - g.okAt : null, misses: g.misses, why: g.why })),
        };
    }
}

module.exports = { Dme, GROUPS, BATCH, DIDS, split };
