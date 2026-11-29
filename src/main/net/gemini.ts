import fs from 'fs';
import path from 'path';
import { createPartFromUri, FileState, GoogleGenAI } from '@google/genai';
import { getGeminiKey } from './settings';
import { listMediaItems } from '../../database/media';
import { getLeagueScores } from '../../database/getLeagueScores';
import { getAllLeaguePlayers } from '../../database/getLeagueRoster';
import { mediaDirFor } from '../ipc/media';
import { seasonPerformances, statLine } from './playerGames';
import type { MediaPlayTag } from '../../shared/types';
import type { NetDescribeMode, NetDescribeOverrides, NetDescribeResult } from '../../shared/netTypes';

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

/**
 * The uploader's own play-by-play, from two real clips (user-supplied,
 * 2026-11-29) — the clearest possible spec for the voice and the level of
 * detail. Lightly copy-edited; the Tennessee one had Clemson's QB mislabeled
 * as Tennessee's (MacIntyre for Vizzina) and is corrected here so the model
 * doesn't learn the slip. They describe OTHER games: the prompt forbids
 * reusing their names or plays.
 */
const STYLE_EXAMPLES = `--- EXAMPLE 1 (a different game: LSU vs Texas Tech, national championship) ---
The highlights start late in the 1st quarter, 4:47 and counting, 1st and 10, at their own 36 yard line, Texas Tech offense with the ball. Texas Tech QB Will Hammond threw the ball over the middle to Texas Tech WR Kenny Johnson, who turned up field before being tackled for a 13 yard reception and a 1st down. A few plays later, on 3rd and 8 from the 50 yard line, Texas Tech QB Will Hammond stepped back in the pocket, and fired the ball deep down the left sideline, to Kenny Johnson again, but he was defensively pass interfered and was unable to catch the ball. The penalty pushed Texas Tech to the opposite 35 yard line and a 1st down. Will Hammond, with pressure coming, threw a checkdown to Texas Tech WR Micah Hudson who ran down the right sideline for a 13 yard reception and another 1st down. Then a few plays later, on 4th and 5, the final play of the 1st quarter, at the 16 yard line, Texas Tech QB Will Hammond throws a pass over the middle but it is batted down by LSU DT Dominick McKinley, turnover on downs. On the ensuing LSU offensive possession, LSU QB Sam Leavitt started the drive with a screen throw to LSU WR Jackson Harris, who streaked down the left sideline, juking one defender and running for a 1st down and a 14 yard reception. On 2nd and 9 of the same drive, Sam Leavitt play-action faked to the RB then threw a quick pass on an in-route to LSU WR Jackson Harris again, this time for a 15 yard reception and 1st down. On the next play LSU RB Harlem Berry would break through the defensive line untouched and rush for an easy 16 yard rush and another 1st down. Then a few plays later, on 3rd and 7, LSU QB Sam Leavitt fired a pass to the right side of the endzone to LSU WR Jackson Harris who, in single coverage, highpointed the ball in the air, caught it, but was then hit in the back in mid air by Texas Tech SS Malik Esquerra, causing Harris to drop the ball for an incompletion, stopping a touchdown. LSU would then kick the first points of the game, 3-0 LSU.

The highlights pick up in the 2nd quarter, 6:01 left, 1st and 10, Texas Tech with the offensive possession, on their 25 yard line. Texas Tech QB Will Hammond throws a quick strike to wide open Texas Tech TE Terrance Carter Jr. who runs for a 16 yard reception and a first down before being tackled. A few plays later on 3rd and 6, Texas Tech QB Will Hammond throws the ball quickly out to the right side of the field after LSU sent 6 on a blitz; Texas Tech HB Cameron Dickey caught the pass and ran for a 22 yard reception before being tackled at the opposite 33 yard line. A few plays later on 1st and 10, Texas Tech QB Will Hammond took a QB draw up the middle with some great blocking, and was tackled at the sticks by an LSU defender but not before Hammond stretched his arm and the ball for a 1st down. Then on 3rd and goal, 1:55 left in the 2nd quarter, from the 7 yard line, Will Hammond stepped back in the pocket, surveyed the field, and was then sacked by LSU DT Dominick McKinley! Texas Tech would kick a field goal, tying the game 3-3. On the ensuing LSU offensive drive, LSU QB Sam Leavitt would fire a quick pass between three Texas Tech defenders to LSU TE Trey'Dez Green for a first down and a 23 yard reception. A few plays later on 2nd and 5, Sam Leavitt, while scrambling to his right, threw a perfect pass over the middle to LSU WR Jackson Harris in stride, which he took for another 1st down and a 17 yard reception. Then on 2nd and goal, 0:19 left in the 2nd quarter, from the 3 yard line, LSU QB Sam Leavitt was sacked for a big loss by Texas Tech LE Trey White. LSU would go on to kick a field goal at the end of the half, 6-3 LSU lead.

The highlights begin in the 3rd quarter, 11:57 and counting, 1st and 10, LSU offensive possession. A few plays later, on 3rd and 7, in a brave call, Sam Leavitt hands the ball off to LSU RB Harlem Berry who uses a stiff arm to truck through Texas Tech MLB Ben Roberts, and continues running forward for a 1st down before being tackled at the 32 yard line. A few plays later on 3rd and 6, from the 8 yard line, 9:53 and counting in the 3rd quarter, LSU QB Sam Leavitt play actioned to Harlem Berry, then threw a FAST pass to the left corner of the end zone between two Texas Tech defenders, right to LSU WR Jayce Brown for a touchdown! 13-3 LSU lead. Then a few plays later, on 3rd and goal from the 1 yard line, Texas Tech RB Cameron Dickey rushes through the middle for an untouched rushing touchdown, tying the game 13-13.

On the next LSU offensive drive, 1st and 10, 4:22 and counting left in the game, from their own 48 yard line, LSU QB Sam Leavitt throws a quick out underneath to LSU WR Winston Watkins Jr. for a 19 yard reception and a 1st down. On the next play, LSU QB Sam Leavitt threw a perfect pass to the endzone to LSU WR Jackson Harris; it landed in Harris's hands but was knocked out at the last moment by Texas Tech CB Amier Boyd for an incompletion. However on the field goal attempt, LSU missed wide right, and the game stays tied at 13-13. A few plays later, on 3rd and 4, 1:29 left in the game, from their own 46 yard line, LSU QB Sam Leavitt took the snap and fired a perfect deep throw over the middle to LSU WR Eugene Wilson III, who beat his defender towards the endzone before he was tackled from behind at the 17 yard line, for a HUGE 37 yard reception. On the next play, LSU would kick a field goal to make the score 16-13 LSU. Texas Tech drove to their 38 yard line with 0:01 left in the game, 4th and 17. Texas Tech QB Will Hammond took the snap, waited for his wide receivers to get downfield, and then wound up to throw the ball but was hit in the abdomen as he threw by LSU ROLB TJ Dottery, which caused the ball to fall way short and incomplete. Winning the national championship for LSU! For the first time since 2019.

--- EXAMPLE 2 (a different game: Tennessee vs Clemson, CFP quarterfinal) ---
The highlights begin in the 1st quarter with the Tennessee offense moving easily down the field. Then on the 3 yard line, 10:00 and counting in the 1st quarter, Tennessee RB DeSean Bishop runs in for an untouched 3 yard rushing TD, 7-0 Tennessee lead. The next highlight is with 3:08 left in the 1st quarter: Tennessee QB George MacIntyre throws a quick slant over the middle to Tennessee WR Braylon Staley for a 4 yard touchdown pass, 14-0 Tennessee. On the next offensive drive by Clemson, Clemson QB Christopher Vizzina takes the snap on 2nd and 10, sits back in the pocket and takes a deep shot to the right side of the field in double coverage to Clemson WR T.J. Moore for a 48 yard completion over two Tennessee defenders. On the very next play, Clemson QB Christopher Vizzina play action fakes to the RB, then throws a dart from the right hash over to the far left corner of the field to Clemson WR T.J. Moore again for a 25 yard reception. Then on 2nd and goal, Clemson RB Gideon Davidson runs in for a 9 yard rushing TD, making the score 14-7, with 1:17 left in the 1st quarter. After getting the ball back on offense, Clemson QB Christopher Vizzina throws an interception to the right side of the field to Tennessee CB Ty Redmond. Two plays later, Tennessee RB DeSean Bishop outran all defenders for a 16 yard rushing TD, 21-7 Tennessee. After a lengthy Clemson offensive drive, Clemson faced a 3rd and goal, with 1:50 left in the 2nd quarter. Clemson QB Christopher Vizzina threw an out route to a double covered Clemson TE Olsen Patt-Henry, who caught the ball short of the endzone at the one; two Tennessee defenders have him in their grasp, but he somehow breaks free of both of them for an amazing feat of strength, keeps his balance and stiff arms a third defender into the endzone for a touchdown, 28-14. Early in the 3rd quarter, 9:44 and counting, Clemson QB Christopher Vizzina threw another interception to Tennessee CB Ty Redmond, this time returned for a 47 yard pick 6, 42-14 Tennessee lead. Tennessee with the upset, 52-17, advancing to their first CFP Semifinal.
--- END OF EXAMPLES ---`;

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
/*
  TWO MODES (user request, 2026-11-29): "every-play" is the full
  play-by-play; "key-plays" is the shorter read — per drive, the 1-2 biggest
  plays and how the drive ended — like the very first version. Both keep the
  every-play INVENTORY (step 1): it's what made the drafts accurate, and it's
  how the key-plays mode picks the right plays instead of the easy ones.
*/
function describeSystem(mode: NetDescribeMode): string {
  const everyPlay = mode === 'every-play';
  return `You are watching a highlight clip from a college football video game (EA Sports College Football) dynasty, with its broadcast audio. You will produce (1) a complete list of every play the clip shows, then (2) the clip's play-by-play description written from that list, for the uploader's video archive.

${
    everyPlay
      ? "MODE: EVERY PLAY. A highlight reel only contains plays someone chose to keep. EVERY play shown belongs in the description — scoring or not: long completions, explosive runs, interceptions and fumbles, sacks, big hits, fourth-down stops, kick or punt returns, two-point tries, penalties that wiped out a big play. Never skip a play because it didn't score."
      : "MODE: KEY PLAYS. The uploader wants the short version this time: for each drive, only its 1-2 biggest plays and how the drive ended. Your play list still covers EVERY play — that's how you pick the right ones — but the description features only the key plays. Every score and every turnover is always featured."
  }

Use EVERYTHING the clip gives you: the commentators' calls, the on-screen score bug (score, quarter, game clock, down and distance), and what you see on each play.

STEP 1 — "plays": go through the clip from start to finish and list each distinct play in order, one entry per snap shown: the clip time it starts (M:SS into the video), quarter and game clock and down-and-distance if the score bug shows them, the team with the ball, a one-to-two sentence summary (who, what, how, how many yards), whether it scored, which drive it belongs to (number the drives 1, 2, 3… in clip order; a new drive starts whenever possession changes), and whether you FEATURE it in the description. Count carefully — a cut between two plays is two entries.

STEP 2 — "description": write the description from YOUR LIST. ${
    everyPlay
      ? 'Feature every entry, in order.'
      : 'For EACH drive: feature its 1-2 biggest plays (the explosive gains, the great catches, the hits or sacks that swung it) and how the drive ended — the score, the turnover, the turnover on downs, the missed or blocked kick, or the stop that forced a punt. Skip routine plays. Every score and every turnover is always featured. Mark exactly the plays you write about as featured.'
  } House style (match this exactly):
- Read the STYLE EXAMPLES below first: write exactly like them — the voice, the rhythm, the level of detail. They come from OTHER games: never reuse their teams, names, scores or plays.
- Chronological prose, a new paragraph when the highlights jump to a new quarter, opened the way the examples do ("The highlights pick up in the 2nd quarter, 6:01 left, 1st and 10, Texas Tech with the ball, on their 25 yard line.").
- Name players as TEAM + POSITION + FULL NAME ("Clemson RB Gideon Davidson"); later in the same drive the name alone is fine. Name the DEFENDER too whenever you can tell who it was — the sack, the pass breakup, the interception, the tackle that saved a touchdown.
- For each play you describe: the quarter and game clock when shown, down and distance, field position ("from the opposite 35 yard line"), how it happened (route, coverage, play action, blitz, scramble, cutback, stiff-arm, a broken tackle, a great catch), the yardage when you can establish it (see YARDAGE), and the outcome ("for a 1st down", "turnover on downs", "incomplete").
${
    everyPlay
      ? '- Plays that didn\'t gain yards still count: incompletions that nearly were touchdowns, balls knocked loose at the last moment, batted passes, sacks, penalties, missed field goals, a failed Hail Mary.'
      : '- A play that didn\'t gain yards is featured only when it decided the drive: the sack that killed it, the fourth-down stop, the missed field goal, the touchdown knocked away on the final snap.'
  } Mention kicks ("LSU would then kick a field goal, 3-0 LSU") and give the score after every score.
- Connect plays the way the examples do ("A few plays later…", "On the very next play…", "On the ensuing LSU offensive drive…").
- A little emphasis for the genuinely big moments is in style — an exclamation point, a capitalized word ("a HUGE 37 yard reception") — but sparingly.
- End with how it finished, if the clip shows it.

ACCURACY:
- Spell names exactly as in the ROSTERS. If you can't tell who made a play, describe them by team and position (and jersey number if visible) — never guess a name.
- The FACTS FROM THE SAVE are verified: never contradict them. The tagged scoring plays are a FACT-CHECK for names, times and scores — not an outline. The clip contains other plays too, and they all belong in your list${everyPlay ? ' and your description' : ''}.
- Describe only what the clip shows or the commentators say. No invented stats.

YARDAGE — the easiest thing to get wrong. A wrong number is worse than no number.
- Establish each play's yards from evidence, in this order: (1) the BOX SCORE below; (2) the commentators saying it; (3) field position — the spot where the play started (score bug / down-and-distance graphic / yard markers) versus where it ended (where he went down, or the next snap's spot and down-and-distance). "1st and 10 at the opposite 35" after a snap from your own 48 is a 17 yard gain.
- BOX SCORE CHECK: every player's game line lists his longest play ("long 23"). A single play can NEVER be longer than that player's long for the game. If a play is clearly his biggest of the day, use the exact long. A player's plays in the clip can't add up to more than his game total.
- In the play list, record the yards and how you know them (yardageBasis). If you can't establish them, set yardageBasis "unsure" and leave yards out — then the description says it in words ("a big gain down the left sideline", "a long catch-and-run to the 17") instead of a number. The style examples use exact numbers because their writer knew them; you only write one when you do.

Plain text inside the JSON fields — no markdown.

STYLE EXAMPLES (the uploader's own writing about OTHER games — copy the voice, never the content). ${
    everyPlay
      ? 'Example 1 is the length and detail for this mode.'
      : 'Example 2 is the length and shape for this mode (the big plays and how each drive ended); Example 1 shows the voice at full length.'
  }
${STYLE_EXAMPLES}`;
}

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
          yards: { type: 'integer', description: 'yards gained (negative for a loss); omit when unsure' },
          yardageBasis: {
            type: 'string',
            enum: ['box-score', 'commentary', 'field-position', 'unsure'],
            description: 'how the yards are known; "unsure" means the description must not state a number',
          },
          scoring: { type: 'boolean' },
          drive: { type: 'integer', description: 'drive number in clip order; a new drive starts when possession changes' },
          featured: { type: 'boolean', description: 'true when the description writes about this play' },
        },
        required: ['clipTime', 'team', 'summary', 'yardageBasis', 'scoring', 'featured'],
        propertyOrdering: ['clipTime', 'quarter', 'gameClock', 'downDistance', 'team', 'summary', 'yards', 'yardageBasis', 'scoring', 'drive', 'featured'],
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
  yards?: number;
  yardageBasis?: string;
  scoring?: boolean;
  drive?: number;
  featured?: boolean;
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

/**
 * Every player's line in this game, from the save's box score — the ground
 * truth for yardage (user report, 2026-11-29: "43 yard reception, 22 yard
 * run" — numbers Gemini guessed). Each line carries the player's LONGEST
 * play, which caps any single play and pins the exact number on the big one.
 */
function boxScoreLines(dynastyId: string, seasonId: number, gameId: number): string {
  const lines = seasonPerformances(dynastyId, seasonId)
    .filter((p) => p.gameId === gameId)
    .sort((a, b) => a.team.localeCompare(b.team) || b.impact - a.impact)
    .map((p) => `${p.team} ${p.position} ${p.name}: ${statLine(p)}`)
    .filter((l) => !l.endsWith(': '));
  return lines.length
    ? `BOX SCORE FOR THIS GAME (exact, from the save — "long N" is that player's longest play of the game):\n${lines.join('\n')}`
    : '';
}

function playLine(p: MediaPlayTag): string {
  const clock = `${Math.floor(p.clockSeconds / 60)}:${String(p.clockSeconds % 60).padStart(2, '0')}`;
  const what = p.playType === 'touchdown' ? 'touchdown' : p.playType === 'fieldGoal' ? 'field goal' : 'safety';
  return `Q${p.quarter} ${clock} — ${p.teamName ?? 'score'} ${what}${p.scorerNames?.length ? ` by ${p.scorerNames.join(' to ')}` : ''}, score after: ${p.awayScore}-${p.homeScore} (away-home)`;
}

/**
 * Flash models this key can call, best first: newest version first, stable
 * before preview, and the "lite" variants last (a lighter model beats no
 * draft when everything else is busy). Used when the preferred model is gone
 * or overloaded.
 */
async function flashModels(ai: GoogleGenAI): Promise<string[]> {
  const names: string[] = [];
  try {
    const pager = await ai.models.list();
    for await (const model of pager) {
      const name = (model.name ?? '').replace(/^models\//, '');
      if (!/flash/i.test(name) || /image|tts|live|audio|embed/i.test(name)) continue;
      if (model.supportedActions && !model.supportedActions.includes('generateContent')) continue;
      names.push(name);
    }
  } catch {
    return []; // can't list — no alternatives, the caller reports the original error
  }
  // "gemini-3.8-flash" > "gemini-2.5-flash": compare the version numbers.
  const version = (n: string) => Number(n.match(/(\d+(?:\.\d+)?)/)?.[1] ?? 0);
  const rank = (n: string) => (/lite/i.test(n) ? 2 : 0) + (/preview|exp/i.test(n) ? 1 : 0);
  return names.sort((a, b) => rank(a) - rank(b) || version(b) - version(a));
}

const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));
const isModelMissing = (err: unknown) => /not found|404|is not supported|does not exist/i.test(errText(err));
/** Google's "busy" family — demand spikes, transient server errors. Worth another model. */
const isOverloaded = (err: unknown) => /\b50[0234]\b|UNAVAILABLE|overloaded|high demand|INTERNAL|DEADLINE_EXCEEDED/i.test(errText(err));

/*
  The SDK retries ONLY when retryOptions is given (verified in @google/genai
  3.6.1's apiCall) — without it a single "high demand" 503 failed the whole
  click (user report, 2026-11-29). Busy-type statuses get backoff retries;
  429 is left out on purpose: a spent quota doesn't come back in seconds.
*/
const RETRY_OPTIONS = { attempts: 4, initialDelay: 2, maxDelay: 20, httpStatusCodes: [408, 500, 502, 503, 504] };
/** Clips up to this long are watched at HIGH_FPS (Google's default is 1 frame/sec). */
const HIGH_FPS_MAX_SECONDS = 10 * 60;
const HIGH_FPS = 3;
/** At most this many different models per click, so a Google-wide outage fails in about a minute, not ten. */
const MAX_MODELS_PER_CLICK = 3;

export async function watchAndDescribe(
  dynastyId: string,
  seasonId: number,
  mediaId: number,
  overrides?: NetDescribeOverrides,
  mode: NetDescribeMode = 'every-play',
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
    game ? boxScoreLines(dynastyId, seasonId, game.gameId) : '',
    teams.length ? `ROSTERS (spell names exactly like this):\n${rosterLines(dynastyId, seasonId, teams)}` : '',
  ]
    .filter(Boolean)
    .join('\n\n');

  const ai = new GoogleGenAI({ apiKey, httpOptions: { retryOptions: RETRY_OPTIONS } });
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

    /*
      Frame rate: Google samples 1 frame/sec by default, so the spot where a
      runner goes down often falls between frames — a real source of wrong
      yardage. Highlight-length clips get 3 fps (more video tokens, still
      cents on Flash); long uploads stay at 1 fps so a full game still fits.
    */
    const durationSec = Number(String(file.videoMetadata?.videoDuration ?? '').replace(/s$/, '')) || 0;
    const videoPart = createPartFromUri(file.uri as string, file.mimeType ?? mimeType);
    if (mimeType.startsWith('video/') && durationSec > 0 && durationSec <= HIGH_FPS_MAX_SECONDS) {
      videoPart.videoMetadata = { fps: HIGH_FPS };
    }
    const send = (model: string, withSchema: boolean) =>
      ai.models.generateContent({
        model,
        contents: [videoPart, `FACTS FROM THE SAVE:\n${facts}`],
        config: {
          systemInstruction: describeSystem(mode),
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

    /*
      Each model already had the SDK's backoff retries. If one is still busy
      (or retired), try the next Flash model with the SAME uploaded video —
      demand spikes usually hit one model at a time.
    */
    let model = resolvedModel ?? PREFERRED_MODEL;
    const tried: string[] = [];
    let retired = false;
    let response;
    for (;;) {
      tried.push(model);
      try {
        response = await request(model);
        break;
      } catch (err) {
        const missing = isModelMissing(err);
        if (!missing && !isOverloaded(err)) throw err;
        retired ||= missing;
        const next = tried.length < MAX_MODELS_PER_CLICK ? (await flashModels(ai)).find((m) => !tried.includes(m)) : undefined;
        if (!next) {
          if (!missing) {
            return {
              ok: false,
              message: `Google's Gemini servers are overloaded right now — that's on Google's side, not your key or the video. Tried ${tried.length} model${tried.length === 1 ? '' : 's'} with retries; give it a few minutes and try again.`,
            };
          }
          throw err;
        }
        model = next;
      }
    }
    // Remember a replacement only when the old name was RETIRED — a busy model
    // is a passing spike, and the preferred one should get the next click.
    if (retired || model === (resolvedModel ?? PREFERRED_MODEL)) resolvedModel = model;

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
      yardsConfirmed: listed.length ? listed.filter((p) => p.yardageBasis && p.yardageBasis !== 'unsure').length : undefined,
      featuredPlays: listed.length ? listed.filter((p) => p.featured !== false).length : undefined,
      drives: listed.length ? new Set(listed.map((p) => p.drive).filter((d) => d !== undefined)).size || undefined : undefined,
      mode,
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
