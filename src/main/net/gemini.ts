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

const DESCRIBE_SYSTEM = `You are watching a highlight clip from a college football video game (EA Sports College Football) dynasty, with its broadcast audio. Write the clip's play-by-play description for the uploader's video archive.

Use EVERYTHING the clip gives you: the commentators' calls, the on-screen score bug (score, quarter, game clock, down and distance), and what you see on each play.

STYLE (match this exactly — the uploader's own house style):
- Chronological prose paragraphs, one play or sequence after another, like: "With 3:08 left in the 1st quarter, Tennessee QB George MacIntyre throws a quick slant over the middle to Tennessee WR Braylon Staley for a 4 yard touchdown pass, 14-0 Tennessee."
- Name players as TEAM + POSITION + FULL NAME ("Clemson RB Gideon Davidson"). Give the quarter and game clock when visible, down and distance when shown, the yardage, how the play happened (route, coverage, cutback, stiff-arm, broken tackles, a great catch), and the score after every score.
- Include notable non-scoring plays: big gains, turnovers (who threw it, who picked it), sacks, fourth-down stops.
- End with one sentence on how it finished, if the clip shows it.

ACCURACY:
- Spell names exactly as in the ROSTERS. If you can't tell who made a play, describe them by team and position (and jersey number if visible) — never guess a name.
- The FACTS FROM THE SAVE are verified: never contradict them. Use them to anchor your timeline.
- Describe only what the clip shows or the commentators say. No invented stats.

Return ONLY the description text — no title, no preamble, no markdown.`;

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
    plays.length ? `SCORING PLAYS TAGGED IN THIS CLIP:\n${plays.map(playLine).join('\n')}` : '',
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

    const request = (model: string) =>
      ai.models.generateContent({
        model,
        contents: [createPartFromUri(file.uri as string, file.mimeType ?? mimeType), `FACTS FROM THE SAVE:\n${facts}`],
        config: { systemInstruction: DESCRIBE_SYSTEM },
      });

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

    const description = (response.text ?? '')
      .replace(/^```[a-z]*\n?|```$/gm, '')
      .trim();
    if (!description) return { ok: false, message: 'Gemini watched the clip but wrote nothing back. Try again.' };
    return { ok: true, description, model };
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
