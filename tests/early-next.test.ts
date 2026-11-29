// "It randomly goes to the next episode midway through" (2026-11-29, watching
// at 2x). Every way an episode could end early: credits markers far from the
// end (a community database answer for another cut, a chapter named
// "Ending", a song two episodes share in the last act), a card on a duration
// that is only the catalog estimate, a countdown measured in media time (5 s
// at 2x), and a conversion that stopped early reporting `ended`.
// Shared by akflixmac and akflixios (identical copies).
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  NEXT_COUNTDOWN_SECONDS,
  advanceCountdown,
  creditsCard,
  endIsReal,
  markersFromChapters,
  nextCountdown,
  plausibleSegment,
  type CountdownClock,
} from "../src/lib/skip/markers";
import { combineOnlineParts, partsFromIntroDb } from "../src/lib/skip/online";
import { analyzeSkipMarkers } from "../src/lib/skip/detector";
import { SkipMemory, type SkipStorage } from "../src/lib/skip/cache";
import { FP_SAMPLE_RATE } from "../src/lib/skip/fingerprint";

/** A 45-minute episode. */
const EPISODE = 2700;
const card = { isEpisode: true, hasNext: true, dismissed: false, durationSettled: true };

test("credits never start midway: only in the last part of the file, running to its end", () => {
  // Real credits seen in the caches: 90-99% of the file (VisionQuest ~280 s
  // of 3737, Dexter 48 s of 3643, Friends ~15 s of 1336).
  assert.equal(plausibleSegment("credits", { start: 3460, end: 3737 }, 3737), true);
  assert.equal(plausibleSegment("credits", { start: 3601, end: 3643 }, 3643), true);
  assert.equal(plausibleSegment("credits", { start: 1321, end: 1336 }, 1336), true);
  // Past the halfway point is not the credits.
  assert.equal(plausibleSegment("credits", { start: 1500, end: EPISODE }, EPISODE), false, "55%");
  assert.equal(plausibleSegment("credits", { start: 1900, end: EPISODE }, EPISODE), false, "70%");
  // Shared audio that stops long before the end is a scene, not the credits.
  assert.equal(plausibleSegment("credits", { start: 2250, end: 2400 }, EPISODE), false, "ends 5 min early");
  // A two-hour movie's credits may be long, never longer than 15 minutes.
  assert.equal(plausibleSegment("credits", { start: 6600, end: 7200 }, 7200), true);
  assert.equal(plausibleSegment("credits", { start: 6000, end: 7200 }, 7200), false);
});

test("one database's credits for another cut, 32 min into a 45 min episode: no card, no countdown", () => {
  // IntroDB alone (TheIntroDB knows nothing) with an outro measured on a
  // different release: it lands at 1920 s of this file (71%).
  const markers = combineOnlineParts([partsFromIntroDb({ outro: { start_ms: 1_920_000, end_ms: 1_960_000 } })], EPISODE);
  for (const time of [1920, 2000, 2100, 2300]) {
    assert.equal(creditsCard({ ...card, markers, time, duration: EPISODE }), null, `card at ${time} s`);
  }
  // The real end still gets the fallback card.
  assert.equal(creditsCard({ ...card, markers, time: EPISODE - 30, duration: EPISODE })?.reason, "fallback");
});

test("an episode's card at credits more than 10 minutes before the end is refused", () => {
  // A 90-minute special: 13 min before the end is plausible for a movie's
  // credits (Watch Credits / Back to browse), not for an episode's Next Episode.
  const markers = { credits: { start: 4600, end: 5400, source: "online" as const } };
  assert.equal(creditsCard({ ...card, markers, time: 4700, duration: 5400 }), null);
  assert.equal(creditsCard({ ...card, isEpisode: false, hasNext: false, markers, time: 4700, duration: 5400 })?.kind, "movie");
});

test("a chapter named Ending or Credits in the middle of the file is not the credits", () => {
  const chapters = [
    { title: "Opening", start: 0, end: 90 },
    { title: "Part 1", start: 90, end: 1500 },
    { title: "Ending", start: 1500, end: 1800 },
    { title: "Part 2", start: 1800, end: EPISODE },
  ];
  assert.equal(markersFromChapters(chapters, EPISODE).credits, undefined);
  const midCredits = [
    { title: "Chapter 1", start: 0 },
    { title: "Credits", start: 1700 },
    { title: "Chapter 3", start: 1760 },
  ];
  assert.equal(markersFromChapters(midCredits, EPISODE).credits, undefined);
  // At the end they are the credits.
  const end = [{ title: "Chapter 1", start: 0 }, { title: "End Credits", start: 2640 }];
  assert.deepEqual(markersFromChapters(end, EPISODE).credits, { start: 2640, end: EPISODE, source: "chapter" });
});

test("no card while the duration is only the catalog estimate (a conversion before its probe)", () => {
  // Catalog: 22 min. The file runs 45 min; 40 s before the estimate's end is midway.
  const estimate = 1320;
  assert.equal(creditsCard({ ...card, markers: {}, time: estimate - 30, duration: estimate, durationSettled: false }), null);
  assert.equal(
    creditsCard({ ...card, markers: { credits: { start: 1300, end: 1320, source: "online" } }, time: 1310, duration: estimate, durationSettled: false }),
    null
  );
});

/** Media time advanced by timeupdates every 250 ms of real time at `rate`. */
function play(clock: CountdownClock, from: number, realSeconds: number, rate: number): { clock: CountdownClock; time: number } {
  let time = from;
  let current = clock;
  for (let tick = 0; tick < realSeconds * 4; tick += 1) {
    time += 0.25 * rate;
    current = advanceCountdown(current, time, rate);
  }
  return { clock: current, time };
}

test("the Next Episode countdown is 10 real seconds at 2x (not 5)", () => {
  const shown = { at: 2600, elapsed: 0 };
  const five = play(shown, 2600, 5, 2);
  assert.ok(Math.abs(five.clock.elapsed - 5) < 0.01, `elapsed ${five.clock.elapsed}`);
  assert.equal(nextCountdown({ autoplay: true, streak: 0, elapsed: five.clock.elapsed }).due, false, "due after 5 real seconds at 2x");
  assert.ok(Math.abs(nextCountdown({ autoplay: true, streak: 0, elapsed: five.clock.elapsed }).left! - 5) < 0.01);
  const ten = play(five.clock, five.time, 5, 2);
  assert.equal(nextCountdown({ autoplay: true, streak: 0, elapsed: ten.clock.elapsed }).due, true);
  // 1x and 0.5x: 10 real seconds too.
  assert.equal(nextCountdown({ autoplay: true, streak: 0, elapsed: play(shown, 2600, 9.5, 1).clock.elapsed }).due, false);
  assert.equal(nextCountdown({ autoplay: true, streak: 0, elapsed: play(shown, 2600, 9.5, 0.5).clock.elapsed }).due, false);
  assert.equal(nextCountdown({ autoplay: true, streak: 0, elapsed: play(shown, 2600, 10, 0.5).clock.elapsed }).due, true);
  assert.equal(NEXT_COUNTDOWN_SECONDS, 10);
});

test("the countdown holds while paused or buffering and ignores seeks", () => {
  let clock: CountdownClock = { at: 2600, elapsed: 0 };
  clock = advanceCountdown(clock, 2601, 1);
  clock = advanceCountdown(clock, 2602, 1);
  clock = advanceCountdown(clock, 2602, 1); // paused / stalled: no time update moves it
  assert.equal(clock.elapsed, 2);
  clock = advanceCountdown(clock, 2650, 1); // a seek forward
  assert.equal(clock.elapsed, 2);
  clock = advanceCountdown(clock, 2620, 1); // a seek back
  assert.equal(clock.elapsed, 2);
  clock = advanceCountdown(clock, 2621, 1);
  assert.equal(clock.elapsed, 3);
});

test("an `ended` far from the end is a stream that stopped, not the end of the episode", () => {
  // A conversion whose source dropped at 23 min: WebKit plays what it has and ends.
  assert.equal(endIsReal({ position: 1380, duration: EPISODE, durationSettled: true }), false);
  assert.equal(endIsReal({ position: EPISODE - 120, duration: EPISODE, durationSettled: true }), false);
  // The end (a little short: audio and video tracks rarely end together).
  assert.equal(endIsReal({ position: EPISODE - 20, duration: EPISODE, durationSettled: true }), true);
  assert.equal(endIsReal({ position: EPISODE, duration: EPISODE, durationSettled: true }), true);
  // Nothing to compare with: the end is the end.
  assert.equal(endIsReal({ position: 600, duration: 0, durationSettled: false }), true);
  // Only the catalog estimate: a generous margin (estimates run minutes off).
  assert.equal(endIsReal({ position: 1300, duration: 1320, durationSettled: false }), true);
  assert.equal(endIsReal({ position: 1380, duration: 2700, durationSettled: false }), false);
});

class MapStorage implements SkipStorage {
  map = new Map<string, string>();
  getItem(key: string) {
    return this.map.get(key) ?? null;
  }
  setItem(key: string, value: string) {
    this.map.set(key, value);
  }
  removeItem(key: string) {
    this.map.delete(key);
  }
}

function lcg(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}
function melody(seconds: number, seed: number): Float64Array {
  const random = lcg(seed);
  const out = new Float64Array(Math.round(seconds * FP_SAMPLE_RATE));
  const noteLength = Math.round(0.3 * FP_SAMPLE_RATE);
  let freq = 0;
  for (let n = 0; n < out.length; n += 1) {
    if (n % noteLength === 0) freq = 196 * Math.pow(2, Math.floor(random() * 24) / 12);
    const t = (n % noteLength) / FP_SAMPLE_RATE;
    out[n] = Math.exp(-4 * t) * (0.4 * Math.sin(2 * Math.PI * freq * t) + 0.15 * Math.sin(4 * Math.PI * freq * t));
  }
  return out;
}
function chatter(seconds: number, seed: number): Float64Array {
  const random = lcg(seed);
  const out = new Float64Array(Math.round(seconds * FP_SAMPLE_RATE));
  let level = 0;
  for (let n = 0; n < out.length; n += 1) {
    if (n % 1200 === 0) level = random() < 0.3 ? 0.02 : 0.1 + random() * 0.3;
    out[n] = level * (random() * 2 - 1);
  }
  return out;
}
function join(...parts: Float64Array[]): Float64Array {
  const out = new Float64Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}
function pcm(audio: Float64Array) {
  return async (start: number, seconds: number) => {
    const from = Math.round(start * FP_SAMPLE_RATE);
    const slice = audio.subarray(from, Math.min(audio.length, from + Math.round(seconds * FP_SAMPLE_RATE)));
    return Int16Array.from(slice, (value) => Math.round(Math.max(-1, Math.min(1, value)) * 32767));
  };
}

test("a song two episodes share in the last act, at different distances from the end, is never offered as credits", async () => {
  // 25-minute episodes. The song plays 4:30 before the end of episode 1 and
  // 3:30 before the end of episode 2: a recurring cue, not the credits (which
  // sit at the same distance from the end in every episode). In episode 2 it
  // straddles a read boundary, so it is "still running" when first seen.
  const SONG = melody(60, 8080);
  const one = join(chatter(1230, 11), SONG, chatter(210, 12));
  const two = join(chatter(1290, 21), SONG, chatter(150, 22));
  const memory = new SkipMemory(new MapStorage());
  const offered: number[] = [];
  const run = (audio: Float64Array, episode: number) =>
    analyzeSkipMarkers({
      identity: { show: "tt-early", season: 1, episode, source: `e${episode}` },
      duration: () => audio.length / FP_SAMPLE_RATE,
      memory,
      adapter: { pcm: pcm(audio) },
      onMarkers: (found) => {
        if (found.credits && episode === 2) offered.push(found.credits.start);
      },
      signal: new AbortController().signal,
      wantIntro: () => false,
    });
  await run(one, 1);
  const second = await run(two, 2);
  assert.equal(second.credits, undefined);
  assert.deepEqual(offered, [], "never offered, not even for a moment");
});
