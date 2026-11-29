/**
 * Background skip-marker detection for one playing episode, in order of
 * preference:
 *   1. markers the file (chapters) or server (Jellyfin segments) names;
 *   2. markers remembered for this exact file;
 *   3. audio fingerprints: the opening minutes are matched against the
 *      season's known intro, else against other episodes' openings (the
 *      longest shared stretch is the intro); the last minutes the same way
 *      for the end credits.
 * Every step is optional and failure-tolerant: playback never waits for it,
 * and nothing is offered unless the evidence is strong (see match.ts).
 */

import { Fingerprinter, type AudioPrint } from "./fingerprint";
import {
  bestCommonSegment,
  findSignature,
  signatureFrom,
  signatureFromRange,
  type Signature,
} from "./match";
import { rememberPrint, type SeasonMemory, type SkipMemory } from "./cache";
import { combineOnlineParts, type OnlineParts } from "./online";
import { abortableSleep } from "./streamReader";
import {
  markersFromChapters,
  mergeMarkers,
  plausibleSegment,
  sameMarkers,
  type MediaChapter,
  type SkipIdentity,
  type SkipMarkers,
  type SkipSegment,
} from "./markers";

export const OPENING_MAX_SECONDS = 600;
export const CLOSING_SECONDS = 360;
export const CHUNK_SECONDS = 60;
export const INTRO_MIN_SECONDS = 15;
export const INTRO_MAX_SECONDS = 180;
export const CREDITS_MIN_SECONDS = 15;
/** End credits run to the end, give or take a post-credits scene or preview. */
export const CREDITS_TAIL_SECONDS = 60;
/**
 * Credits sit at the same distance from the end in every episode of a season
 * (give or take a preview): audio two episodes share at distances further
 * apart than this is a recurring song or cue, not the credits.
 */
export const CREDITS_POSITION_AGREEMENT = 45;
/** Intro (and credits) signatures kept per season: intros can change mid-season. */
export const MAX_SIGNATURES = 3;

export interface SkipSourceAdapter {
  /** Chapters in the file's container, if it has any. */
  chapters?: (signal: AbortSignal) => Promise<MediaChapter[]>;
  /** Markers a server already knows (e.g. Jellyfin media segments). */
  known?: (signal: AbortSignal) => Promise<SkipMarkers>;
  /** Mono 8 kHz 16-bit PCM of [start, start + seconds) in media time (less at the end). */
  pcm?: (start: number, seconds: number, signal: AbortSignal) => Promise<Int16Array>;
  /** Resolves when reading the file's last minutes is acceptable. Absent: read them right away. */
  closingReady?: (signal: AbortSignal) => Promise<void>;
  /** Stops a read in progress at once (the episode changed or the player closed). */
  cancel?: () => void;
  /** The public timestamp databases' answers (online.ts); used below chapters and fingerprints. */
  online?: (signal: AbortSignal) => Promise<OnlineParts[] | null>;
}

export interface SkipAnalysis {
  identity: SkipIdentity;
  /** Media duration in seconds; 0 while unknown. */
  duration: () => number;
  memory: SkipMemory;
  adapter: SkipSourceAdapter;
  onMarkers: (markers: SkipMarkers) => void;
  signal: AbortSignal;
  log?: (message: string) => void;
  /** Checked before reading the opening (false: e.g. resumed past it on a slow stream). */
  wantIntro?: () => boolean;
  /** Resolves when reading the file may start (playback under way). Online markers never wait for it. */
  audioReady?: (signal: AbortSignal) => Promise<void>;
}

/** Seconds at the end that are searched for the end credits. */
export function closingWindow(duration: number): number {
  return Math.min(CLOSING_SECONDS, Math.max(150, duration * 0.3));
}

export function openingWindow(duration: number): number {
  if (!(duration > 0)) return OPENING_MAX_SECONDS;
  return Math.min(OPENING_MAX_SECONDS, duration, Math.max(180, duration * 0.45));
}

function aborted(signal: AbortSignal) {
  if (signal.aborted) throw new DOMException("Skip analysis stopped", "AbortError");
}

function knownSignature(list: Signature[], candidate: Signature): boolean {
  return list.some((existing) => {
    const hit = findSignature(existing, { ...candidate, offset: 0 }, { minCoverage: 0.8 });
    return hit !== null && Math.abs(existing.seconds - candidate.seconds) < 6;
  });
}

/** Reads [start, end) chunk by chunk into one fingerprint, calling `step` after each. */
async function fingerprintRange(
  adapter: SkipSourceAdapter,
  start: number,
  end: number,
  signal: AbortSignal,
  step: (print: AudioPrint, readUntil: number) => boolean
): Promise<{ print: AudioPrint; complete: boolean }> {
  const fingerprinter = new Fingerprinter(start);
  let position = start;
  let complete = false;
  while (position < end) {
    aborted(signal);
    const seconds = Math.min(CHUNK_SECONDS, end - position);
    const pcm = await adapter.pcm!(position, seconds, signal);
    aborted(signal);
    fingerprinter.push(pcm);
    position += pcm.length / 8000;
    const short = pcm.length < seconds * 8000 * 0.9;
    if (short) complete = true; // end of the file (or of what can be read)
    if (step(fingerprinter.print(), position) || short) break;
  }
  if (position >= end - 1) complete = true;
  return { print: fingerprinter.print(), complete };
}

export async function analyzeSkipMarkers(job: SkipAnalysis): Promise<SkipMarkers> {
  const { identity, memory, adapter, signal } = job;
  const log = job.log ?? (() => {});
  let shown: SkipMarkers = {};
  let named: SkipMarkers = {};
  let found: SkipMarkers = {};
  let online: OnlineParts[] = [];
  const publish = () => {
    if (signal.aborted) return;
    const duration = job.duration();
    // The file's own names first, then what was found in this exact file, then
    // the databases (measured on someone else's copy).
    const merged = mergeMarkers(named, found, combineOnlineParts(online, duration));
    for (const kind of ["intro", "recap", "credits"] as const) {
      const segment = merged[kind];
      if (segment && !plausibleSegment(kind, segment, duration)) delete merged[kind];
    }
    if (!sameMarkers(merged, shown)) {
      shown = merged;
      job.onMarkers(merged);
    }
  };

  // 0. The databases, as soon as they answer (often before the first frame,
  // and at once from memory): a first episode needs nothing played before it.
  const onlineDone = (adapter.online?.(signal) ?? Promise.resolve(null))
    .then((parts) => {
      if (!parts?.length) return;
      online = parts;
      log(`online: ${JSON.stringify(combineOnlineParts(online, job.duration()))}`);
      publish();
    })
    .catch(() => {});

  // What was found in this exact file before (local, so at once too).
  const cached = memory.markers(identity);
  if (cached) {
    found = Object.fromEntries(
      Object.entries(cached).map(([kind, segment]) => [kind, { ...(segment as SkipSegment), source: "cache" }])
    ) as SkipMarkers;
  }
  publish();

  // Reading the file (its chapters, then audio) waits until playback is
  // under way: it must never take bandwidth from the start.
  if (job.audioReady) await job.audioReady(signal);
  aborted(signal);

  // 1. What the file or server names.
  const [chapters, known] = await Promise.all([
    adapter.chapters?.(signal).catch(() => [] as MediaChapter[]) ?? Promise.resolve([] as MediaChapter[]),
    adapter.known?.(signal).catch(() => ({}) as SkipMarkers) ?? Promise.resolve({} as SkipMarkers),
  ]);
  aborted(signal);
  named = mergeMarkers(markersFromChapters(chapters, job.duration()), known);
  if (chapters.length) log(`chapters: ${chapters.map((chapter) => chapter.title).join(", ")}`);

  publish();

  const season: SeasonMemory = memory.season(identity);
  let seasonChanged = false;
  const save = () => {
    if (seasonChanged) memory.saveSeason(identity, season);
    seasonChanged = false;
    const keep = mergeMarkers(found);
    if (keep.intro || keep.credits || keep.recap) {
      memory.saveMarkers(
        identity,
        Object.fromEntries(
          Object.entries(keep).map(([kind, segment]) => [kind, { ...(segment as SkipSegment), source: "fingerprint" }])
        ) as SkipMarkers
      );
    }
  };

  if (!adapter.pcm) {
    await onlineDone;
    // Online credits need the duration, which a stream may report late.
    for (let waited = 0; online.length && !(job.duration() > 0) && waited < 120; waited += 1) {
      await abortableSleep(1000, signal);
    }
    publish();
    return shown;
  }
  // 3a. The intro, from the opening minutes.
  if (!named.intro && !found.intro && (job.wantIntro?.() ?? true)) {
    const window = openingWindow(job.duration());
    type Candidate = { start: number; end: number; how: string; paired: boolean; sources: Set<string> };
    let learned: { print: AudioPrint; start: number; end: number } | null = null;
    let shownSupport = 0;
    // Agreement needed: a stretch shared with one other episode only can be a
    // scene the two have in common (a "previously on" replaying that one's
    // cold open). Once the season holds two or more references (episodes or
    // known intros), the intro must be seen in at least two of them.
    const references =
      season.intro.length + season.openings.filter((other) => other.episode !== identity.episode).length;
    const needed = references >= 2 ? 2 : 1;
    const opening = await fingerprintRange(adapter, 0, window, signal, (print, readUntil) => {
      // Every complete sighting so far: the season's known intros, and the
      // longest stretch shared with each other episode's opening. One sighting
      // may hold only part of the intro (an episode with dialogue over its
      // start, or a shortened one), so overlapping sightings are joined (each
      // part is audio this episode verifiably shares, from each reference it
      // was seen in). The best supported, then longest, wins.
      const candidates: Candidate[] = [];
      season.intro.forEach((signature, index) => {
        const hit = findSignature(signature, print, { range: [0, readUntil] });
        if (hit && hit.end < readUntil - 3) {
          candidates.push({
            start: hit.start,
            end: hit.end,
            how: `season intro, ${Math.round(hit.coverage * 100)}% matched`,
            paired: false,
            sources: new Set([`intro:${index}`]),
          });
        }
      });
      for (const other of season.openings) {
        if (other.episode === identity.episode) continue;
        const match = bestCommonSegment(print, other.print, {
          minSeconds: INTRO_MIN_SECONDS,
          maxSeconds: INTRO_MAX_SECONDS,
          aRange: [0, readUntil],
          bRange: [0, openingWindow(other.duration)],
        });
        if (match && match.a.end < readUntil - 5) {
          candidates.push({
            start: match.a.start,
            end: match.a.end,
            how: `shared with episode ${other.episode}, ${Math.round(match.ratio * 100)}% dense`,
            paired: true,
            sources: new Set([`episode:${other.episode}`]),
          });
        }
      }
      const joined: Candidate[] = [];
      for (const candidate of candidates.sort((x, y) => x.start - y.start)) {
        const previous = joined[joined.length - 1];
        if (previous && candidate.start < previous.end - 2) {
          previous.start = Math.min(previous.start, candidate.start);
          previous.end = Math.max(previous.end, candidate.end);
          previous.how = `${previous.how} + ${candidate.how}`;
          previous.paired = previous.paired || candidate.paired;
          candidate.sources.forEach((source) => previous.sources.add(source));
        } else {
          joined.push({ ...candidate, sources: new Set(candidate.sources) });
        }
      }
      const best = joined
        .filter((candidate) => candidate.sources.size >= needed && plausibleSegment("intro", candidate, job.duration()))
        .sort((x, y) => y.sources.size - x.sources.size || y.end - y.start - (x.end - x.start))[0];
      const current = found.intro;
      const better =
        best &&
        (!current ||
          best.sources.size > shownSupport ||
          (best.sources.size === shownSupport && best.end - best.start > current.end - current.start + 1));
      if (best && better) {
        found = { ...found, intro: { start: best.start, end: best.end, source: "fingerprint" } };
        shownSupport = best.sources.size;
        const longestKnown = Math.max(0, ...season.intro.map((signature) => signature.seconds));
        if (best.paired || best.end - best.start > longestKnown + 2) learned = { print, start: best.start, end: best.end };
        log(`intro ${best.start.toFixed(1)}-${best.end.toFixed(1)} s (${best.how})`);
        publish();
      }
      return false;
    });
    if (learned) {
      const { print, start, end } = learned as { print: AudioPrint; start: number; end: number };
      const signature = signatureFromRange(print, start, end);
      if (!knownSignature(season.intro, signature)) {
        season.intro = [...season.intro, signature].slice(-MAX_SIGNATURES);
        seasonChanged = true;
      }
    }
    if (opening.complete && opening.print.hashes.length > 100) {
      season.openings = rememberPrint(season.openings, {
        episode: identity.episode,
        print: opening.print,
        duration: job.duration(),
      });
      seasonChanged = true;
    }
    save();
  }

  publish(); // the duration may have arrived since (online credits use it)

  // 3b. The end credits, from the last minutes (once the duration is known).
  // Read chunk by chunk like the opening, so "Next episode" can appear as soon
  // as the shared closing audio is seen running up to what has been read.
  if (!named.credits && !found.credits) {
    if (adapter.closingReady) await adapter.closingReady(signal);
    aborted(signal);
    const duration = job.duration();
    // Online credits wait for the duration; it is surely known by now.
    publish();
    if (duration >= 300) {
      const start = duration - closingWindow(duration);
      const acceptCredits = (from: number, how: string) => {
        const segment = { start: from, end: duration };
        if (!plausibleSegment("credits", segment, duration)) return false;
        found = { ...found, credits: { ...segment, source: "fingerprint" } };
        log(`credits from ${from.toFixed(1)} s (${how})`);
        publish();
        return true;
      };
      /** Credits seen in what was read so far. Credits run to the end (give or
       * take a post-credits scene): until the end is read only a stretch still
       * running at the read position counts, and at the end only one that
       * reaches it. A shared cue that stops earlier is not them. */
      const sighting = (print: AudioPrint, readUntil: number, final: boolean) => {
        const reaches = (end: number) => (final ? end >= duration - CREDITS_TAIL_SECONDS : end >= readUntil - 5);
        for (const signature of [...season.credits].reverse()) {
          const hit = findSignature(signature, print, { range: [start, readUntil] });
          if (hit && reaches(hit.end)) {
            return { from: hit.start, how: `season credits, ${Math.round(hit.coverage * 100)}% matched`, match: null };
          }
        }
        for (const other of [...season.closings].reverse()) {
          if (other.episode === identity.episode) continue;
          const match = bestCommonSegment(print, other.print, {
            minSeconds: CREDITS_MIN_SECONDS,
            maxSeconds: CLOSING_SECONDS,
            aRange: [start, readUntil],
            bRange: [other.duration - closingWindow(other.duration), other.duration],
          });
          if (!match || !reaches(match.a.end)) continue;
          const fromEnd = duration - match.a.start;
          const otherFromEnd = other.duration - match.b.start;
          if (Math.abs(fromEnd - otherFromEnd) > CREDITS_POSITION_AGREEMENT) {
            log(
              `closing audio shared with episode ${other.episode} is not the credits: ` +
                `${fromEnd.toFixed(0)} s before the end here, ${otherFromEnd.toFixed(0)} s there`
            );
            continue;
          }
          return { from: match.a.start, how: `shared with episode ${other.episode}, ${fromEnd.toFixed(0)} s before the end`, match };
        }
        return null;
      };
      const closing = await fingerprintRange(adapter, start, duration, signal, (print, readUntil) => {
        if (!found.credits && readUntil < duration - 1) {
          const seen = sighting(print, readUntil, false);
          if (seen) acceptCredits(seen.from, seen.how);
        }
        return false;
      });
      const print = closing.print;
      // The whole closing: the final say (an early sighting that does not hold
      // up is withdrawn), and learn from the full stretch.
      const final = sighting(print, duration, true);
      // (Set by the read callbacks above, which TypeScript does not follow.)
      const early = found.credits as SkipSegment | undefined;
      if (final && (!early || Math.abs(early.start - final.from) > 3)) {
        acceptCredits(final.from, final.how);
      } else if (!final && early && closing.complete) {
        const { credits: _withdrawn, ...rest } = found;
        found = rest;
        log("credits withdrawn: the shared stretch stops before the end");
        publish();
      }
      if (final?.match && found.credits) {
        const signature = signatureFrom(print, final.match.a);
        if (!knownSignature(season.credits, signature)) {
          season.credits = [...season.credits, signature].slice(-MAX_SIGNATURES);
          seasonChanged = true;
        }
      }
      if (closing.complete && print.hashes.length > 100) {
        season.closings = rememberPrint(season.closings, { episode: identity.episode, print, duration });
        seasonChanged = true;
      }
      save();
    }
  }
  await onlineDone;
  return shown;
}
