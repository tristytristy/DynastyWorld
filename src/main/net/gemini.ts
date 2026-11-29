import fs from 'fs';
import path from 'path';
import { createPartFromUri, FileState, GoogleGenAI } from '@google/genai';
import { getGeminiKey } from './settings';
import { listMediaItems } from '../../database/media';
import { getLeagueScores } from '../../database/getLeagueScores';
import { getAllLeaguePlayers } from '../../database/getLeagueRoster';
import { mediaDirFor } from '../ipc/media';
import type { MediaPlayTag } from '../../shared/types';
import type { NetDescribeOverrides, NetDescribeResult } from '../../shared/netTypes';

/**
 * 🎬 WATCH & DESCRIBE (user request, 2026-11-29). Claude takes still images
 * only — no video, no audio — so the user was hand-typing a paragraph of
 * play-by-play per clip for the Net to have anything to talk about. Gemini
 * accepts the actual video file, picture AND sound: it hears the broadcast
 * commentary, reads the score bug, and watches the plays. It drafts the
 * clip's description; Claude keeps writing everything downstream from it
 * (Tube comments, Board threads, the Historian all already read it).
 *
 * The save's own facts ride along — the tagged game's score, the uploader's
 * tagged scoring plays (scorers, quarter, clock), and both rosters — so
 * names are spelled right and the draft never contradicts the archive.
 *
 * Privacy: the clip is uploaded to Google for processing and deleted right
 * after. (On Google's free tier, inputs may be used to improve its products.)
 */

/**
 * The SDK's own quickstart model at the version we ship (@google/genai
 * 3.6.1). Google retires model names over time, so a "not found" falls back
 * to the newest Flash model the key can see.
 */
const PREFERRED_MODEL = 'gemini-3.8-flash';
let resolvedModel: string | null = null;

const MIME_BY_EXT: Record<string, string> = {
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  webm: 'video/webm',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
};

/** Google's per-file upload cap (2 GB); bigger files fail with a clear message instead of a long wasted upload. */
const MAX_UPLOAD_BYTES = 2 * 1024 * 1024 * 1024;
/** How long to wait for Google to finish processing an upload. A full game can take a few minutes. */
const PROCESSING_TIMEOUT_MS = 10 * 60 * 1000;

/*
  LIST FIRST, THEN WRITE (user report, 2026-11-29: drafts covered the scoring
  plays and skipped the big non-scoring plays on the drives). The model could
  see those plays fine — 1 frame/sec plus the commentary call covers a 5-second
  completion — but the old prompt handed it the tagged scoring plays as an
  "anchor" for the timeline and only asked for "notable" other plays, so it
  wrote the touchdowns and compressed everything between them. Now it must
  inventory EVERY play shown (the response schema puts the list before the
  paragraph, so it's written first) and the paragraph is written from that
  list; the save's scoring plays are demoted to a fact-check.
*/
const DESCRIBE_SYSTEM = `You are watching a highlight clip from a college football video game (EA Sports College Football) dynasty, with its broadcast audio. You will produce (1) a complete list of every play the clip shows, then (2) the clip's play-by-play description written from that list, for the uploader's video archive.

A highlight reel only contains plays someone chose to keep. EVERY play shown belongs in the description — scoring or not: long completions, explosive runs, interceptions and fumbles, sacks, big hits, fourth-down stops, kick or punt returns, two-point tries, penalties that wiped out a big play. Never skip a play because it didn't score.

Use EVERYTHING the clip gives you: the commentators' calls, the on-screen score bug (score, quarter, game clock, down and distance), and what you see on each play.

STEP 1 — "plays": go through the clip from start to finish and list each distinct play in order, one entry per snap shown: the clip time it starts (M:SS into the video), quarter and game clock and down-and-distance if the score bug shows them, the team with the ball, a one-to-two sentence summary (who, what, how, how many yards), and whether it scored. Count carefully — a cut between two plays is two entries.

STEP 2 — "description": write the description from YOUR LIST, covering every entry in order. House style (match this exactly):
- Chronological prose paragraphs, like: "With 3:08 left in the 1st quarter, Tennessee QB George MacIntyre throws a quick slant over the middle to Tennessee WR Braylon Staley for a 4 yard touchdown pass, 14-0 Tennessee." and "On the next Clemson drive, Clemson QB Christopher Vizzina takes the snap on 2nd and 10 and takes a deep shot down the right side into double coverage to Clemson WR T.J. Moore for a 48 yard completion over two Tennessee defenders."
- Name players as TEAM + POSITION + FULL NAME ("Clemson RB Gideon Davidson"). Give the quarter and game clock when visible, down and distance when shown, the yardage, how the play happened (route, coverage, play action, cutback, stiff-arm, broken tackles, a great catch), and the score after every score.
- Connect plays the way a fan retells a game ("On the very next play…", "Two plays later…", "After getting the ball back…").
- End with one sentence on how it finished, if the clip shows it.

ACCURACY:
- Spell names exactly as in the ROSTERS. If you can't tell who made a play, describe them by team and position (and jersey number if visible) — never guess a name.
- The FACTS FROM THE SAVE are verified: never contradict them. The tagged scoring plays are a FACT-CHECK for names, times and scores — not an outline. The clip contains other plays too, and they all belong in your list and your description.
- Describe only what the clip shows or the commentators say. No invented stats.

Plain text inside the JSON fields — no markdown.`;

/** Enforced response shape. Property order puts the inventory first, so it's generated before the prose. */
const DESCRIBE_SCHEMA = {
  type: 'object',
  properties: {
    plays: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          clipTime: { type: 'string', description: 'M:SS into the video where the play starts' },
          quarter: { type: 'string' },
          gameClock: { type: 'string' },
          downDistance: { type: 'string' },
          team: { type: 'string', description: 'team with the ball' },
          summary: { type: 'string' },
          scoring: { type: 'boolean' },
        },
        required: ['clipTime', 'team', 'summary', 'scoring'],
        propertyOrdering: ['clipTime', 'quarter', 'gameClock', 'downDistance', 'team', 'summary', 'scoring'],
      },
    },
    description: { type: 'string' },
  },
  required: ['plays', 'description'],
  propertyOrdering: ['plays', 'description'],
};

interface DescribedPlay {
  clipTime?: string;
  summary?: string;
  scoring?: boolean;
}

function rosterLines(dynastyId: string, seasonId: number, teamNames: string[]): string {
  const players = getAllLeaguePlayers(dynastyId, seasonId) ?? [];
  return teamNames
    .map((team) => {
      const list = players
        .filter((p) => p.teamDisplayName === team)
        .sort((a, b) => a.position.localeCompare(b.position) || a.jerseyNumber - b.jerseyNumber)
        .map((p) => `#${p.jerseyNumber} ${p.position} ${p.firstName} ${p.lastName}`);
      return list.length ? `${team}: ${list.join('; ')}` : '';
    })
    .filter(Boolean)
    .join('\n');
}

function playLine(p: MediaPlayTag): string {
  const clock = `${Math.floor(p.clockSeconds / 60)}:${String(p.clockSeconds % 60).padStart(2, '0')}`;
  const what = p.playType === 'touchdown' ? 'touchdown' : p.playType === 'fieldGoal' ? 'field goal' : 'safety';
  return `Q${p.quarter} ${clock} — ${p.teamName ?? 'score'} ${what}${p.scorerNames?.length ? ` by ${p.scorerNames.join(' to ')}` : ''}, score after: ${p.awayScore}-${p.homeScore} (away-home)`;
}

/** The newest Flash model this key can call — used only when the preferred name is gone. */
async function newestFlashModel(ai: GoogleGenAI): Promise<string | null> {
  const names: string[] = [];
  const pager = await ai.models.list();
  for await (const model of pager) {
    const name = (model.name ?? '').replace(/^models\//, '');
    if (!/flash/i.test(name) || /lite|image|tts|live|audio|embed/i.test(name)) continue;
    if (model.supportedActions && !model.supportedActions.includes('generateContent')) continue;
    names.push(name);
  }
  // "gemini-3.8-flash" > "gemini-2.5-flash": compare the version numbers.
  const version = (n: string) => (n.match(/(\d+(?:\.\d+)?)/)?.[1] ? Number(n.match(/(\d+(?:\.\d+)?)/)![1]) : 0);
  names.sort((a, b) => version(b) - version(a) || Number(/preview|exp/i.test(a)) - Number(/preview|exp/i.test(b)));
  return names[0] ?? null;
}

const isModelMissing = (err: unknown) => /not found|404|is not supported|does not exist/i.test(err instanceof Error ? err.message : String(err));

export async function watchAndDescribe(
  dynastyId: string,
  seasonId: number,
  mediaId: number,
  overrides?: NetDescribeOverrides,
): Promise<NetDescribeResult> {
  const apiKey = getGeminiKey();
  if (!apiKey) {
    return { ok: false, message: 'Watch & describe needs a Google AI Studio key — add it in The Net → Feed → settings.' };
  }
  const item = (listMediaItems(dynastyId, seasonId) ?? []).find((m) => m.id === mediaId);
  if (!item) return { ok: false, message: 'That upload no longer exists.' };

  const filePath = path.join(mediaDirFor(dynastyId), item.fileName);
  const ext = path.extname(item.fileName).slice(1).toLowerCase();
  const mimeType = MIME_BY_EXT[ext];
  if (!mimeType) return { ok: false, message: `Gemini can't read .${ext} files — MP4 or WebM works best.` };
  let size: number;
  try {
    size = fs.statSync(filePath).size;
  } catch {
    return { ok: false, message: "The clip's file is missing from the media library — relink it first." };
  }
  if (size > MAX_UPLOAD_BYTES) {
    return { ok: false, message: `This file is ${(size / 1024 ** 3).toFixed(1)} GB — Google's limit is 2 GB per upload. Trim it or export at a lower bitrate.` };
  }

  // The facts the save already knows — the FORM's current tags when given,
  // so this works right after tagging, before Save.
  const gameId = overrides ? overrides.gameId : item.gameId;
  const plays = overrides ? overrides.plays : item.plays ?? [];
  const game = gameId != null ? getLeagueScores(dynastyId, seasonId)?.games.find((g) => g.gameId === gameId) ?? null : null;
  const teams = game ? [game.awayTeamName, game.homeTeamName] : [];
  const leaguePlayers = getAllLeaguePlayers(dynastyId, seasonId) ?? [];
  const playerIds = overrides ? overrides.playerIds : item.playerIds ?? [];
  const tagged = playerIds
    .map((pid) => leaguePlayers.find((p) => p.id === pid))
    .filter((p): p is NonNullable<typeof p> => Boolean(p))
    .map((p) => `${p.teamDisplayName} ${p.position} ${p.firstName} ${p.lastName}`);
  const facts = [
    game
      ? `GAME: ${game.awayTeamName} at ${game.homeTeamName}, week ${game.week}${game.bowlName ? ` (${game.bowlName})` : ''}${game.homeScore != null && game.awayScore != null ? ` — final ${game.awayTeamName} ${game.awayScore}, ${game.homeTeamName} ${game.homeScore}` : ''}`
      : 'GAME: not tagged',
    plays.length ? `SCORING PLAYS THE UPLOADER TAGGED (a fact-check for names, times and scores — NOT an outline; the clip shows other plays too):\n${plays.map(playLine).join('\n')}` : '',
    tagged.length ? `PLAYERS TAGGED BY THE UPLOADER: ${tagged.join(', ')}` : '',
    item.description ? `THE UPLOADER'S CURRENT NOTE (may be partial; the clip is the authority on what happens): ${item.description}` : '',
    teams.length ? `ROSTERS (spell names exactly like this):\n${rosterLines(dynastyId, seasonId, teams)}` : '',
  ]
    .filter(Boolean)
    .join('\n\n');

  const ai = new GoogleGenAI({ apiKey });
  let uploadedName: string | undefined;
  try {
    let file = await ai.files.upload({ file: filePath, config: { mimeType, displayName: item.fileName } });
    uploadedName = file.name;
    // Videos are processed before they can be prompted with.
    const started = Date.now();
    while (file.state === FileState.PROCESSING) {
      if (Date.now() - started > PROCESSING_TIMEOUT_MS) {
        return { ok: false, message: 'Google took too long processing the clip. Try again, or try a shorter clip.' };
      }
      await new Promise((r) => setTimeout(r, 3000));
      file = await ai.files.get({ name: file.name as string });
    }
    if (file.state === FileState.FAILED || !file.uri) {
      return { ok: false, message: `Google couldn't process the clip${file.error?.message ? `: ${file.error.message}` : ''}.` };
    }

    const send = (model: string, withSchema: boolean) =>
      ai.models.generateContent({
        model,
        contents: [createPartFromUri(file.uri as string, file.mimeType ?? mimeType), `FACTS FROM THE SAVE:\n${facts}`],
        config: {
          systemInstruction: DESCRIBE_SYSTEM,
          responseMimeType: 'application/json',
          ...(withSchema ? { responseJsonSchema: DESCRIBE_SCHEMA } : {}),
        },
      });
    // If a model ever refuses the enforced schema, retry without it: the
    // prompt still asks for the list first, so coverage survives.
    const request = async (model: string) => {
      try {
        return await send(model, true);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!/schema/i.test(msg) || /API key/i.test(msg)) throw err;
        return send(model, false);
      }
    };

    let model = resolvedModel ?? PREFERRED_MODEL;
    let response;
    try {
      response = await request(model);
    } catch (err) {
      if (!isModelMissing(err)) throw err;
      const fallback = await newestFlashModel(ai);
      if (!fallback || fallback === model) throw err;
      model = fallback;
      response = await request(model);
    }
    resolvedModel = model;

    const raw = (response.text ?? '').trim();
    let description = '';
    let listed: DescribedPlay[] = [];
    try {
      const parsed = JSON.parse(raw.replace(/^```[a-z]*\n?|```$/gm, '')) as { plays?: DescribedPlay[]; description?: string };
      listed = Array.isArray(parsed.plays) ? parsed.plays : [];
      description = (parsed.description ?? '').trim();
      // A list with no prose still beats nothing: stitch the summaries.
      if (!description && listed.length) description = listed.map((p) => p.summary ?? '').filter(Boolean).join(' ');
    } catch {
      // Not JSON after all — treat the reply as the description itself.
      description = raw.replace(/^```[a-z]*\n?|```$/gm, '').trim();
    }
    if (!description) return { ok: false, message: 'Gemini watched the clip but wrote nothing back. Try again.' };
    const scoring = listed.filter((p) => p.scoring === true).length;
    return {
      ok: true,
      description,
      model,
      playsListed: listed.length || undefined,
      nonScoringPlays: listed.length ? listed.length - scoring : undefined,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    // Only blame the key when GOOGLE says so — a bare 403 can just as well be
    // a work network's filter blocking the request.
    if (/API key not valid|API_KEY_INVALID|PERMISSION_DENIED|UNAUTHENTICATED/i.test(msg)) {
      return { ok: false, message: 'Google rejected the key — check the Google AI Studio key in The Net → Feed → settings.' };
    }
    if (/fetch failed|ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|network|\b403\b/i.test(msg)) {
      return { ok: false, message: "Couldn't reach Google — check the internet connection (a work network can block it)." };
    }
    if (/429|RESOURCE_EXHAUSTED|quota/i.test(msg)) {
      return { ok: false, message: "Google's rate limit or free-tier quota was hit — wait a minute and try again." };
    }
    return { ok: false, message: `Watch & describe failed: ${msg}` };
  } finally {
    // Don't leave the clip sitting on Google's servers.
    if (uploadedName) await ai.files.delete({ name: uploadedName }).catch(() => undefined);
  }
}
