// COD Golf — HOLE-ENTRY VOICE NOTICE (v285.19, Dan Dec 20, 2026)
// Dan's idea: if the scorer goes too long without entering a hole, the app
// speaks up once — "Hole N hasn't been entered yet" — so a forgotten hole is
// caught on the course instead of at the card check. Designed to NOT be
// annoying: the wait (X) is learned from the group's own pace that day
// (gaps between hole completions), set at 1.5x the rolling median gap,
// clamped to 12–30 minutes; until 3 gaps exist, X is a flat 20 minutes.
// Fires at most twice per hole (second time after another full X), and
// never after the round ends.
//
// Self-contained poller: it only READS App.d on a timer and calls
// App.speak(..., force=true) — the same force path as hole-completion
// naming (v285.12). It hooks no App function, so the shotgun.js /
// special.js overrides cannot bypass it, and it cannot break navigation
// or scoring if it fails (everything is wrapped in try/catch).
// Exemptions, matching the app's own precedents: special rounds (their
// holes complete by different rules — checkMissedHole exempts them too)
// and rounds with voice alerts off (App.speak enforces voiceEnabled).
// TEST ROUNDS (d.isTestMode, set by Test Fill): X is 1 minute so Dan can
// test the notice on his phone without waiting out a real pace clock.
(function () {
    'use strict';

    var LS_KEY = 'COD_NOTICE_v285_19';
    var POLL_MS = 20000;
    var DEFAULT_X_MIN = 20;   // until the app has 3 real gaps to learn from
    var MIN_X_MIN = 12;       // never nag sooner than this on a fast day
    var MAX_X_MIN = 30;       // never wait longer than this on a slow day
    var CUSHION = 1.5;        // X = 1.5 x median gap between hole completions
    var TEST_X_MIN = 1;       // test rounds only
    var MAX_SPEAKS_PER_HOLE = 2;

    function load() {
        try { return JSON.parse(localStorage.getItem(LS_KEY)) || {}; }
        catch (e) { return {}; }
    }
    function store(st) {
        try { localStorage.setItem(LS_KEY, JSON.stringify(st)); } catch (e) {}
    }
    // Same relative-hole math as shotgun.js getAbsHole (identical for any start).
    function relToAbs(start, rh) { return ((start + rh - 2) % 18) + 1; }

    function fingerprint(d) {
        return [d.crs || '', parseInt(d.start, 10) || 1,
                (d.ps || []).join('|'), d.gameType || ''].join('~');
    }

    // A hole counts as ENTERED when every active player has a score > 0 —
    // the same test checkAuto uses to auto-advance. cc_match mirrors scores
    // from slots 0 and 2, so only those are tested, as in checkMissedHole.
    function holeComplete(d, absH) {
        var s = d.s && d.s[absH];
        if (!s) return false;
        var indices = d.gameType === 'cc_match' ? [0, 2] : [0, 1, 2, 3];
        var active = 0, ok = true;
        for (var k = 0; k < indices.length; k++) {
            var i = indices[k];
            if (d.ps && d.ps[i]) {
                active++;
                if (s[i] === undefined || s[i] <= 0) ok = false;
            }
        }
        return active > 0 && ok;
    }

    function median(arr) {
        var a = arr.slice().sort(function (x, y) { return x - y; });
        var m = Math.floor(a.length / 2);
        return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
    }

    function check(nowMs) {
        try {
            if (!window.App || !App.d || !App.speak) return;
            var d = App.d;
            if (!d.ps || !d.ps.some(function (x) { return x; })) return; // no round set up
            if (d.roundEnded) return;
            if (d.special) return;              // special rounds exempt (app precedent)
            if (!d.voiceEnabled) return;        // voice alerts off — stay silent
            var now = (typeof nowMs === 'number') ? nowMs : Date.now();
            var start = parseInt(d.start, 10) || 1;

            var st = load();
            var fp = fingerprint(d);
            if (st.fp !== fp) st = { fp: fp, anchor: now, enteredAt: {}, spoken: {} };
            if (!st.enteredAt) st.enteredAt = {};
            if (!st.spoken) st.spoken = {};
            if (!st.anchor) st.anchor = now;

            // Snapshot completeness in PLAY order (relative holes 1..18,
            // shotgun-safe) and stamp when each hole is first seen complete.
            var complete = {}, completeCount = 0, rh, absH;
            for (rh = 1; rh <= 18; rh++) {
                absH = relToAbs(start, rh);
                complete[rh] = holeComplete(d, absH);
                if (complete[rh]) {
                    completeCount++;
                    if (!st.enteredAt[rh]) st.enteredAt[rh] = now;
                }
            }
            // Scores wiped under the same setup = a new round: reset the clock.
            if (completeCount === 0 && Object.keys(st.enteredAt).length > 0) {
                st.enteredAt = {}; st.spoken = {}; st.anchor = now;
                store(st);
                return;
            }
            if (completeCount >= 18) { store(st); return; }  // round fully entered

            // Target = first unentered hole in play order.
            var targetRh = 0;
            for (rh = 1; rh <= 18; rh++) { if (!complete[rh]) { targetRh = rh; break; } }
            if (!targetRh) { store(st); return; }

            // The wait runs from the last completed hole before the target
            // (or from first sight of the round if none is complete yet).
            var lastT = st.anchor;
            for (rh = targetRh - 1; rh >= 1; rh--) {
                if (st.enteredAt[rh]) { lastT = st.enteredAt[rh]; break; }
            }

            // Learn X from today's pace: gaps between consecutive completed
            // holes in play order, rolling median of the last 5.
            var gaps = [];
            for (rh = 2; rh <= 18; rh++) {
                if (st.enteredAt[rh] && st.enteredAt[rh - 1]) {
                    gaps.push((st.enteredAt[rh] - st.enteredAt[rh - 1]) / 60000);
                }
            }
            gaps = gaps.slice(-5);
            var xMin;
            if (d.isTestMode) xMin = TEST_X_MIN;
            else if (gaps.length >= 3) {
                xMin = Math.min(MAX_X_MIN, Math.max(MIN_X_MIN, CUSHION * median(gaps)));
            } else xMin = DEFAULT_X_MIN;

            var waitedMin = (now - lastT) / 60000;
            var rec = st.spoken[targetRh] || { n: 0, at: 0 };
            if (waitedMin >= xMin && rec.n < MAX_SPEAKS_PER_HOLE &&
                (now - rec.at) >= xMin * 60000) {
                var absT = relToAbs(start, targetRh);
                App.speak('Hole ' + absT + " hasn't been entered yet.", null, true);
                rec.n++; rec.at = now;
                st.spoken[targetRh] = rec;
            }
            store(st);
        } catch (e) { /* the notice must never break the app */ }
    }

    setInterval(function () { check(); }, POLL_MS);
    document.addEventListener('visibilitychange', function () {
        if (!document.hidden) check();
    });
    // Exposed for the ship harness (and console checks); not used by the app.
    window.CODNotice = { check: check, key: LS_KEY };
})();
