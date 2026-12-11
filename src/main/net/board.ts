import { buildWeekContext } from './context';
import { generateJson, hasLiveEngine, NetClaudeError } from './claude';
import { resolveHandle } from './generate';
import { getLeagueScores } from '../../database/getLeagueScores';
import { listMediaForGame } from '../../database/media';
import { CFP_ROUND_NAMES } from '../../shared/cfpBowls';
import { realHistoryNote } from './canon';
import { sanitizeTubeCitations, seasonLedger, seasonPhaseNote, seasonTubeLibrary } from './seasonDigest';
import { gameLeadersText, seasonStandoutsText } from './playerGames';
import { dynastyMemoryText, dynastyTimelineText } from './dynastyMemory';
import { recordAlertsText } from '../../database/getRecordBook';
import { getDynastyById } from '../../database/helpers';
import {
  clearWeekThreads,
  ensureAccounts,
  getAccounts,
  getRecentPosts,
  getThread,
  getThreads,
  getUnansweredUserPosts,
  insertPosts,
  lastInsertId,
  postExists,
} from '../../database/dynastyNet';
import { withBatchedPersist } from '../../database/init';
import type { CastMember } from './cast';
import type { NetAccount, NetGenerateResult, NetPost } from '../../shared/netTypes';

/**
 * TheSideline.net — the Net's message board, run like the national CFB
 * board: game threads for the week's biggest games ANYWHERE in the country,
 * rival fanbases with team flairs piling in, and a core of flairless
 * regulars who've been posting since dial-up. The user posts like any other
 * member.
 */

export const BOARD_CAST: CastMember[] = [
  {
    handle: 'OldGold_Stan',
    displayName: 'OldGold_Stan',
    kind: 'bot',
    persona: 'Board elder, joined day one. Types multi-paragraph essays with a formal sign-off. Remembers every season and corrects everyone, gently.',
  },
  {
    handle: 'xX_BlitzKing_Xx',
    displayName: 'xX_BlitzKing_Xx',
    kind: 'bot',
    persona: 'Perpetual doomer. Every win is fool’s gold, every loss is the end of the program. CAPS when spiraling.',
  },
  {
    handle: 'StatGuy_Larry',
    displayName: 'StatGuy_Larry',
    kind: 'bot',
    persona: 'Posts tables of numbers nobody asked for and stands by them. Signature: "The numbers don’t lie. People do."',
  },
  {
    handle: 'FireEveryone_Frank',
    displayName: 'FireEveryone_Frank',
    kind: 'bot',
    persona: 'Wants the coach fired after wins AND losses. Has drafted the same "it’s time for a change" post since forever.',
  },
  {
    handle: 'ConcessionsConnie',
    displayName: 'ConcessionsConnie',
    kind: 'bot',
    persona: 'Season-ticket holder since before the board existed. Derails arguments with tailgate menus and parking-lot gossip, then drops one devastatingly correct football take.',
  },
  {
    handle: 'Lurker_Since_09',
    displayName: 'Lurker_Since_09',
    kind: 'bot',
    persona: 'Almost never posts. When they do, it’s one short line the whole board quotes for weeks.',
  },
];

/** A team's resident board poster — the flair in the display name is the whole identity, r/CFB style. */
function flairPoster(teamName: string): CastMember {
  const compact = teamName.replace(/[^A-Za-z0-9]/g, '');
  return {
    handle: `${compact}_faithful`,
    displayName: `${compact}_faithful [${teamName}]`,
    kind: 'bot',
    persona: `${teamName} flair. Lives in that team's game threads: euphoric in wins, inconsolable in losses, always convinced the refs were against them. Feuds with rival flairs.`,
  };
}

interface FeaturedGame {
  gameId: number;
  /** A CFP game of any round — always featured, never crowded out by bowls. */
  isPlayoff: boolean;
  away: string;
  home: string;
  awayRank: number | null;
  homeRank: number | null;
  awayScore: number;
  homeScore: number;
  winner: string;
  loser: string;
  bowlName: string | null;
  isNationalChampionship: boolean;
  weight: number;
}

/** The week's slate, ranked by how loudly the national board would care. */
function featuredGames(dynastyId: string, seasonId: number, week: number, userTeam: string): FeaturedGame[] {
  const games = getLeagueScores(dynastyId, seasonId)?.games ?? [];
  const out: FeaturedGame[] = [];
  for (const g of games) {
    if (g.week !== week || g.homeScore === null || g.awayScore === null) continue;
    const homeWon = g.homeScore > g.awayScore;
    const winnerRank = homeWon ? g.homeRank : g.awayRank;
    const loserRank = homeWon ? g.awayRank : g.homeRank;
    const isPlayoff = g.isNationalChampionship || CFP_ROUND_NAMES.has(g.bowlName ?? '');
    let weight = 0;
    if (g.isNationalChampionship) weight += 100;
    // Every playoff game outranks any regular bowl: a chaotic Potato Bowl can
    // join the slate, but never displace a CFP game from it (user report,
    // 2026-09-03 — first-round week showed 2 of 4 CFP games).
    else if (isPlayoff) weight += 90;
    else if (g.weekType === 'ConferenceChampionship') weight += 60;
    else if (g.bowlName) weight += 35;
    if (winnerRank !== null && loserRank !== null) weight += 30;
    else if (winnerRank !== null || loserRank !== null) weight += 12;
    if (loserRank !== null && winnerRank === null) weight += 30; // upset
    const margin = Math.abs(g.homeScore - g.awayScore);
    if (margin <= 3) weight += 12;
    if (g.homeScore + g.awayScore >= 80) weight += 8;
    if (g.homeTeamName === userTeam || g.awayTeamName === userTeam) weight += 20;
    if (weight === 0) continue;
    out.push({
      gameId: g.gameId,
      isPlayoff,
      away: g.awayTeamName,
      home: g.homeTeamName,
      awayRank: g.awayRank,
      homeRank: g.homeRank,
      awayScore: g.awayScore,
      homeScore: g.homeScore,
      winner: homeWon ? g.homeTeamName : g.awayTeamName,
      loser: homeWon ? g.awayTeamName : g.homeTeamName,
      bowlName: g.bowlName,
      isNationalChampionship: g.isNationalChampionship,
      weight,
    });
  }
  /*
    EVERY playoff game gets a thread — the cap only limits the undercard. A
    CFP first-round week reads as 4 playoff threads plus the 3 loudest bowls;
    a normal week stays at the top 5.
  */
  const sorted = out.sort((a, b) => b.weight - a.weight);
  const playoff = sorted.filter((g) => g.isPlayoff);
  const rest = sorted.filter((g) => !g.isPlayoff);
  return [...playoff, ...rest.slice(0, Math.max(5 - playoff.length, 3))];
}

function gameThreadTitle(g: FeaturedGame): string {
  const r = (rank: number | null) => (rank ? `#${rank} ` : '');
  return `[Post Game Thread] ${r(g.winner === g.home ? g.homeRank : g.awayRank)}${g.winner} defeats ${r(g.winner === g.home ? g.awayRank : g.homeRank)}${g.loser} ${Math.max(g.homeScore, g.awayScore)}-${Math.min(g.homeScore, g.awayScore)}${g.bowlName ? ` (${g.bowlName})` : ''}`;
}

function castPromptOf(cast: CastMember[]): string {
  return cast.map((c) => `${c.handle}${c.displayName !== c.handle ? ` (${c.displayName})` : ''}: ${c.persona}`).join('\n');
}

function boardCastPrompt(): string {
  return castPromptOf(BOARD_CAST);
}

function ensureBoardAccounts(dynastyId: string, extra: CastMember[] = []): Map<string, NetAccount> {
  const accounts = ensureAccounts(dynastyId, [SIDELINE_BOT, ...BOARD_CAST, ...extra]);
  return new Map(accounts.map((a) => [a.handle, a]));
}

/** The living, Claude-invented board population (kind 'board'). Grows over time. */
function boardPopulation(dynastyId: string): NetAccount[] {
  return getAccounts(dynastyId).filter((a) => a.kind === 'board');
}

function sanitizeBoardHandle(raw: string): string {
  return raw.replace(/^@+/, '').replace(/[^A-Za-z0-9_]/g, '').slice(0, 28);
}

interface ModelUser {
  handle: string;
  displayName: string;
  persona: string;
}

const POPULATION_SYSTEM = `You invent the user base of TheSideline.net — the national college-football message board of a video-game dynasty universe, in the culture of the big CFB subreddit. Create 14 distinct posters: reddit-style usernames (mixed styles — years, puns, references, underscores; no two alike), most carrying a team flair in the display name like "corn_husked_2011 [Nebraska]", spread across conferences and including the listed must-cover teams; 3-4 flairless veterans with no allegiance. Each gets a one-line persona with a specific quirk or running bit (posting habits, obsessions, catchphrases, rivalries). No real-world people. Return ONLY JSON: [{"handle","displayName","persona"}] — handle is letters/digits/underscores only.`;

/**
 * Populate (or grow) the board with Claude-invented posters. Called on the
 * live path only; inventing nobody is fine — the board just posts with who
 * it has.
 */
async function ensurePopulation(dynastyId: string, mustCoverTeams: string[]): Promise<void> {
  if (boardPopulation(dynastyId).length >= 8) return;
  const users = await generateJson<ModelUser[]>(
    POPULATION_SYSTEM,
    `MUST-COVER TEAMS (at least one flaired poster each):\n${mustCoverTeams.join(', ')}`,
    2500,
  );
  installBoardUsers(dynastyId, users);
}

function installBoardUsers(dynastyId: string, users: ModelUser[]): void {
  const taken = new Set(getAccounts(dynastyId).map((a) => a.handle.toLowerCase()));
  const wanted: CastMember[] = [];
  // Model JSON can come back in the wrong shape; a non-array means "nobody new", never a crash.
  for (const u of Array.isArray(users) ? users : []) {
    const handle = sanitizeBoardHandle(u.handle ?? '');
    if (handle.length < 3 || taken.has(handle.toLowerCase())) continue;
    taken.add(handle.toLowerCase());
    wanted.push({
      handle,
      displayName: (u.displayName ?? handle).slice(0, 60),
      kind: 'board',
      persona: (u.persona ?? '').slice(0, 300),
    });
  }
  if (wanted.length) ensureAccounts(dynastyId, wanted);
}

function boardMemory(dynastyId: string): string {
  const recent = getRecentPosts(dynastyId, 30, ['thread', 'reply']);
  if (!recent.length) return '';
  const lines = recent.map((r) => `${r.handle}${r.isUser ? ' [the human poster]' : ''}: ${r.body}`);
  return `\n\nRECENT BOARD HISTORY (stay consistent, keep the grudges and running bits going):\n${lines.join('\n')}`;
}

interface ModelReply {
  author: string;
  body: string;
  likes?: number;
  /** One level of nesting only — a direct response to the parent comment. */
  replies?: { author: string; body: string; likes?: number }[];
}

interface ModelThread {
  title: string;
  author: string;
  body: string;
  upvotes?: number;
  replies?: ModelReply[];
}

/** A delayed answer to a take the human dropped between generations. */
interface ModelLateReply {
  toPostId: number;
  author: string;
  body: string;
  likes?: number;
}

/**
 * The board's scorekeeping bot — every [Post Game Thread] is OP'd by it with a
 * plain box-score body, the way the real CFB subreddit's referee bot posts
 * game threads. Mechanical on purpose: the OP is data, the comments are life.
 */
const SIDELINE_BOT: CastMember = {
  handle: 'SidelineBot',
  displayName: 'SidelineBot [Bot]',
  kind: 'bot',
  persona: 'Automated game-thread poster. Posts the final score and says nothing else, ever.',
};

function pgtBody(g: FeaturedGame): string {
  const r = (rank: number | null) => (rank ? `#${rank} ` : '');
  const lines = [
    `Final: ${r(g.awayRank)}${g.away} ${g.awayScore} — ${r(g.homeRank)}${g.home} ${g.homeScore}`,
  ];
  if (g.isNationalChampionship) lines.push('National Championship');
  else if (g.bowlName) lines.push(g.bowlName);
  lines.push('', 'Box score provided by The Sideline Wire');
  return lines.join('\n');
}

const BOARD_WEEK_SYSTEM = `You write the comments of TheSideline.net — the national college-football board of a video-game dynasty universe, with the exact culture of the big CFB subreddit's game threads. Everything factual (scores, records, ranks, streaks) must come from the provided data — never invent results.

Return ONLY JSON: {"newUsers":[{"handle","displayName","persona"}],"threads":[{"title","author","body","upvotes":int,"replies":[{"author","body","likes":int,"replies":[{"author","body","likes":int}]}]}],"lateReplies":[{"toPostId":int,"author","body","likes":int}]}.

STRUCTURE:
- One thread for EACH featured game, title EXACTLY as provided. For these game threads the OP is already posted by a score bot — set "author" to "SidelineBot" and "body" to "" and write ONLY the replies (10-16 for the biggest game, 6-10 for the rest).
- Then 2-3 national talk threads (poll gripes, "so the top four are...", coach hot seat, am-I-crazy posts) — these you author fully: a real poster as OP, short body, 5-8 replies.
- "newUsers": up to 4 new posters if a featured fanbase has nobody (reddit-style usernames, flair in displayName like "corn_husked_2011 [Nebraska]"). Empty array if not needed.
- "lateReplies": if the prompt lists UNANSWERED POSTS FROM THE HUMAN MEMBER, write 1-2 replies to each (toPostId = that post's id) — bots finally responding to their take: agree, argue, quote-riff it. Empty array if none listed.
- Authors must be existing population usernames, your newUsers, or "SidelineBot" (OP only).

HOW REAL GAME-THREAD COMMENTS SOUND — follow this closely:
- LENGTH MIX, every thread. Roughly half the comments are short gut reactions (5-25 words, several under 10 — lowercase, "lol", "lmao", "bro", fragments fine). A third are mid-size: 2-4 full sentences with an actual thought (what flipped the game, why the line got cooked, what this does to the poll). And every game thread carries 1-2 genuinely LONG comments (60-150 words): a fan talking themselves through the loss paragraph by paragraph, a tactical breakdown of how the game was actually won, an "I was at this game" story told properly with details, or a flairless veteran putting the result in perspective. Long comments have complete sentences and can use paragraph breaks.
- THE EFFORTPOST: the BIGGEST game's thread gets one true effortpost (150-250 words, paragraph breaks, maybe a couple of "- " bullets mid-post) — the comment the whole board points at all week. Serious analysis grounded entirely in the data, written by someone who clearly rewatched everything. Huge likes.
- NOT EVERYONE IS CLEVER. Short comments are plain gut reactions: "WE ARE SO BACK", "i hate this sport", "fire him. i mean it this time", "that man is playing a different sport". Never polished stand-up bits with twist endings on ordinary comments — length comes from having something to say, not from performing.
- ONE stats-dump comment in the BIGGEST game's thread only: a bullet list (use "- " lines) of 4-7 dry factual nuggets pulled strictly from the data (records, ranks, margins, season points). It gets huge likes. Its author is a numbers-account type.
- Quote-riffs: a reply quoting a fragment of the parent with "&gt;" on its own line, then a response — sometimes one line, sometimes a real rebuttal.
- Nested replies (the inner "replies" array) are direct responses — pile-ons, corrections, one-word agreements, AND real comebacks: let 1-2 disagreements per thread actually go back and forth with substance (2-3 sentences each) instead of ending after one shot.
- Fanbase truth: losers doom-spiral or go silent-then-one-liner, winners are euphoric and briefly insufferable, neutrals drive by with jokes. Flairless veterans post perspective.
- MORE r/CFB TEXTURE, sprinkled where they fit (not all in every thread): conference solidarity and slander ("MACtion stays undefeated", "typical Big Ten rock fight"), referee grievances with a specific call, an "I was at this game" anecdote with one concrete detail (the crowd, the weather, the guy behind them), self-aware fanbase misery ("first time?" / "this is why we can't have nice things"), a "put him in the portal" or hot-seat joke, and the occasional comment that's just the score typed back in disbelief.
- BOX SCORES: each featured game lists its real box score leaders — PGT comments should quote them ("QB went 24/31, 356, 3 TD", "held their RB to 41 yards"). Never invent a stat line that isn't listed.
- SUBSTANCE FLOOR: 1-2 comments per thread should contain a real football observation someone could only make from the data (the margin, the ranks, a scorer, the record it produces) — short is fine, empty is not. NEVER a bare year or vague nostalgia with no referent: any callback must name what actually happened.
- LIKES: reddit-shaped. Top comment in a big thread 800-6000, mid comments 40-900, late/niche 3-60, and one mildly downvoted take (-5 to -25) somewhere per week. Thread "upvotes" 200-8000 by game size.
- Continuity: keep grudges and running bits from the board history going; call back to old takes.`;


/** The human member's board identity line for prompts — flair means the bots treat them as that fanbase. */
function humanFlairLine(dynastyId: string): string {
  const flair = getDynastyById(dynastyId)?.boardFlair ?? '';
  return flair
    ? `\nTHE HUMAN MEMBER wears the flair [${flair}] — treat them as a ${flair} fan in this community.`
    : '\nTHE HUMAN MEMBER wears no flair — flairless veteran treatment.';
}

export async function generateBoardWeek(
  dynastyId: string,
  seasonId: number,
  regenerate = false,
): Promise<NetGenerateResult> {
  const ctx = buildWeekContext(dynastyId, seasonId);
  if (!ctx) return { ok: false, engine: 'offline', message: 'No synced data for this season yet.', postsAdded: 0 };
  if (regenerate) clearWeekThreads(dynastyId, seasonId, ctx.week);
  // One board-generation per week: threads carry the week, so bail politely if it's covered.
  const existing = getThreads(dynastyId, seasonId).filter((t) => t.week === ctx.week && t.accountKind !== 'user');
  if (existing.length > 0) {
    return {
      ok: true,
      engine: 'offline',
      message: `The board already argued about Week ${ctx.week} — Regenerate redoes it; fresh threads arrive once more games are in the books (play or advance, then sync).`,
      postsAdded: 0,
    };
  }

  const featured = featuredGames(dynastyId, seasonId, ctx.week, ctx.userTeam);
  const featuredTeams = [...new Set(featured.flatMap((g) => [g.home, g.away]))];

  const gameList = featured
    .map(
      (g, i) =>
        `${i + 1}. TITLE: ${gameThreadTitle(g)}\n   final: ${g.away}${g.awayRank ? ` (#${g.awayRank})` : ''} ${g.awayScore} @ ${g.home}${g.homeRank ? ` (#${g.homeRank})` : ''} ${g.homeScore}${g.isNationalChampionship ? ' — NATIONAL CHAMPIONSHIP' : ''}${(() => {
          const leaders = gameLeadersText(dynastyId, seasonId, g.gameId);
          return leaders ? `\n${leaders}` : '';
        })()}`,
    )
    .join('\n');

  /*
    THE FILM ROOM (user idea, 2026-08-22): DynastyTube uploads tagged to a
    featured game are eyewitness material — the description, tagged players,
    and tagged scoring plays carry details the box score doesn't ("Indiana
    fumbled with :25 left"). Fed into the prompt per game so a few commenters
    in that game's thread talk like people who actually watched.
  */
  const filmRoom = featured
    .map((g) => {
      const clips = listMediaForGame(dynastyId, seasonId, g.gameId);
      if (!clips.length) return null;
      const lines = clips.slice(0, 4).map((m) => {
        const players = m.taggedPlayers.map((tp) => `${tp.firstName} ${tp.lastName}`).join(', ');
        const plays = (m.plays ?? [])
          .slice(0, 6)
          .map((pl) => `${pl.teamName ?? ''} ${pl.playType}${pl.scorerNames?.length ? ` by ${pl.scorerNames.join(' to ')}` : pl.playType === 'touchdown' ? ' (unlisted scorer — possibly defense/special teams)' : ''} Q${pl.quarter} (${pl.awayScore}-${pl.homeScore} after)`.trim())
          .join('; ');
        return `  - "${m.tubeTitle || m.description || m.fileName}"${m.tubeTitle && m.description ? ` (${m.description})` : ''}${players ? ` — players: ${players}` : ''}${plays ? ` — plays shown: ${plays}` : ''}`;
      });
      return `${gameThreadTitle(g)}:\n${lines.join('\n')}`;
    })
    .filter((entry): entry is string => entry !== null);
  const filmRoomSection = filmRoom.length
    ? `\n\nTHE FILM ROOM (fan-uploaded highlights for these games — commenters have watched them; in those threads let 1-3 comments reference these specific details naturally, like people who saw the broadcast; never contradict them):\n${filmRoom.join('\n')}`
    : '';

  // Takes the human dropped that nobody ever answered \u2014 this week's pass
  // finally responds to them (the "replies arrive over time" half of the
  // inbox feature, user pick 2026-09-19).
  const unanswered = getUnansweredUserPosts(dynastyId);
  const unansweredSection = unanswered.length
    ? `\n\nUNANSWERED POSTS FROM THE HUMAN MEMBER (write 1-2 lateReplies to each \u2014 the board finally noticed):\n${unanswered
        .map((u) => `id ${u.id} (wk ${u.week}, in "${u.threadTitle}"): ${u.body}`)
        .join('\n')}`
    : '';

  let threads: ModelThread[];
  let lateReplies: ModelLateReply[] = [];
  let engine: 'claude' | 'offline' = 'offline';
  let message: string | undefined;
  let byHandle: Map<string, NetAccount>;
  if (hasLiveEngine()) {
    try {
      // The population is Claude-invented too: seeded on first live run,
      // grown by the weekly call's newUsers as fresh fanbases get featured.
      await ensurePopulation(dynastyId, [ctx.userTeam, ...featuredTeams].filter(Boolean));
      const population = boardPopulation(dynastyId);
      const out = await generateJson<{ newUsers?: ModelUser[]; threads: ModelThread[]; lateReplies?: ModelLateReply[] }>(
        BOARD_WEEK_SYSTEM,
        `POPULATION (existing posters):\n${population.map((a) => `${a.handle} (${a.displayName}): ${a.persona}`).join('\n')}\n\nFEATURED GAMES (one [Post Game Thread] each, exact titles):\n${gameList}${filmRoomSection}${unansweredSection}\n\nWEEK CONTEXT:\n${JSON.stringify(ctx, null, 1)}${seasonLedger(dynastyId, seasonId, ctx.userTeam)}${seasonStandoutsText(dynastyId, seasonId, 24)}${recordAlertsText(dynastyId, seasonId, ctx.week)}${dynastyTimelineText(dynastyId)}${seasonPhaseNote(seasonId)}${boardMemory(dynastyId)}${ctx.neutral ? '\n\nNOTE: This dynasty is run by a NEUTRAL COMMISSIONER \u2014 no team is "the user\'s team". The board covers the nation; do not treat any fanbase as the home crowd.' : ''}${realHistoryNote(ctx.firstSeasonYear)}${humanFlairLine(dynastyId)}`,
        24000, // a playoff week carries up to 7 threads with effortpost-length comments
      );
      installBoardUsers(dynastyId, out.newUsers ?? []);
      threads = out.threads ?? [];
      lateReplies = out.lateReplies ?? [];
      engine = 'claude';
      ensureBoardAccounts(dynastyId); // the score bot must exist before PGT OPs insert
      byHandle = new Map(getAccounts(dynastyId).map((a) => [a.handle, a]));
    } catch (err) {
      message = err instanceof NetClaudeError ? `${err.message} — used the offline engine instead.` : undefined;
      threads = offlineBoardWeek(ctx.userTeam, ctx.userRecord, ctx.week, featured);
      byHandle = ensureBoardAccounts(dynastyId, featuredTeams.map(flairPoster));
    }
  } else {
    threads = offlineBoardWeek(ctx.userTeam, ctx.userRecord, ctx.week, featured);
    byHandle = ensureBoardAccounts(dynastyId, featuredTeams.map(flairPoster));
  }

  // Game threads are OP'd by the score bot with a mechanical box-score body,
  // whatever the model set — exact titles are the join key back to the game.
  const pgtByTitle = new Map(featured.map((g) => [gameThreadTitle(g), g]));

  const added = withBatchedPersist(() => {
    let n = 0;
    for (const t of threads) {
      const game = pgtByTitle.get(t.title);
      const author = game ? resolveHandle(byHandle, SIDELINE_BOT.handle) : resolveHandle(byHandle, t.author);
      if (!author) continue;
      insertPosts(dynastyId, [
        {
          seasonId,
          accountId: author.id,
          kind: 'thread',
          title: t.title,
          body: game ? pgtBody(game) : t.body,
          likes: t.upvotes ?? Math.max(150, (game?.weight ?? 4) * 60),
          week: ctx.week,
        },
      ]);
      const threadId = lastInsertId();
      n += 1;
      if (threadId === 0) continue;
      for (const r of t.replies ?? []) {
        const replier = resolveHandle(byHandle, r.author);
        if (!replier) continue;
        insertPosts(dynastyId, [
          { seasonId, accountId: replier.id, kind: 'reply', parentId: threadId, body: r.body, likes: r.likes ?? 0, week: ctx.week },
        ]);
        const replyId = lastInsertId();
        n += 1;
        if (replyId === 0) continue;
        for (const rr of r.replies ?? []) {
          const child = resolveHandle(byHandle, rr.author);
          if (!child) continue;
          insertPosts(dynastyId, [
            { seasonId, accountId: child.id, kind: 'reply', parentId: replyId, body: rr.body, likes: rr.likes ?? 0, week: ctx.week },
          ]);
          n += 1;
        }
      }
    }
    // Late replies land under the human's old posts — only the ids we
    // actually offered, and only if the post still exists.
    const offered = new Set(unanswered.map((u) => u.id));
    for (const lr of lateReplies) {
      if (!offered.has(lr.toPostId) || !postExists(dynastyId, lr.toPostId)) continue;
      const author = resolveHandle(byHandle, lr.author);
      if (!author) continue;
      insertPosts(dynastyId, [
        { seasonId, accountId: author.id, kind: 'reply', parentId: lr.toPostId, body: lr.body, likes: lr.likes ?? 0, week: ctx.week },
      ]);
      n += 1;
    }
    return n;
  });
  return { ok: true, engine, message, postsAdded: added };
}

function offlineBoardWeek(team: string, record: string, week: number, featured: FeaturedGame[] = []): ModelThread[] {
  // PGT bodies are overridden with the score-bot box score at insert time
  // (see pgtByTitle) — offline only supplies the comment section.
  const gameThreads: ModelThread[] = featured.map((g, i) => ({
    title: gameThreadTitle(g),
    author: SIDELINE_BOT.handle,
    body: '',
    upvotes: 400 + g.weight * 40,
    replies: [
      { author: flairPoster(g.winner).handle, body: g.isNationalChampionship ? 'NATIONAL CHAMPS. im not okay lol' : 'never a doubt. ok several doubts', likes: 900 - i * 120 },
      {
        author: flairPoster(g.loser).handle,
        body: 'i am never watching this sport again. see everyone next saturday',
        likes: 640 - i * 90,
        replies: [{ author: 'xX_BlitzKing_Xx', body: 'welcome to how i feel EVERY week', likes: 88 }],
      },
      { author: 'StatGuy_Larry', body: `- Final margin: ${Math.abs(g.homeScore - g.awayScore)}\n- Combined points: ${g.homeScore + g.awayScore}\n\nThe numbers don't lie. People do.`, likes: 1200 - i * 150 },
      { author: 'Lurker_Since_09', body: 'good game', likes: 45 },
    ],
  }));
  return [
    ...gameThreads,
    {
      title: `week ${week} was a psyop and i can prove it`,
      author: 'xX_BlitzKing_Xx',
      body: 'i watched every one of these games. none of them were real.' + (team ? ` also ${team} is ${record} and nobody wants to talk about it` : ''),
      upvotes: 310,
      replies: [
        { author: 'OldGold_Stan', body: 'They were real. I attended one.\n\n\u2014 Stan', likes: 240 },
        { author: 'FireEveryone_Frank', body: 'fire everyone involved. the refs too', likes: 96 },
        { author: 'ConcessionsConnie', body: 'the brisket stand behind 114 was real. best thing i saw all day', likes: 71 },
      ],
    },
  ];
}

/*
  ═══ USER-FACING CONVERSATION (rebuilt 2026-09-28) ═══

  Three user reports drove this section:
  1. Replies to a real question ("best games of 2026, DynastyTube games only")
     came back short and interchangeable — the prompt only knew the current
     week. Every prompt below now carries the whole SEASON LEDGER and the
     season's DYNASTYTUBE library, plus explicit answer-the-question rules.
  2. "I have to wait until next week for replies" — replies WERE instant, but
     landed as new top-level comments instead of under the human's comment,
     so it looked unanswered (and the inbox's unanswered-posts pass agreed,
     nesting "late" replies a week later). Replies now nest under the
     human's comment, and any comment can be replied to directly.
  3. "Load more comments / load more threads", like the Tube's More button.
*/

interface Draft {
  author: string;
  body: string;
  likes?: number;
  /** load-more only: the existing comment id this answers; null/absent = top-level. */
  replyTo?: number | null;
  replies?: { author: string; body: string; likes?: number }[];
}

const BOARD_ANSWER_RULES = `ANSWERING A REAL QUESTION — when a post asks for something (best/most entertaining games, rankings, "who's better", predictions, "what was the most X", "am I crazy or…"), the board ANSWERS it the way a good r/CFB discussion thread does:
- Every substantive answer takes a DIFFERENT pick or angle. Two people naming the same #1 must argue about the order or the reason. Disagreement is the point; interchangeable answers are the failure mode.
- Ground every answer in the SEASON LEDGER and DYNASTYTUBE lists: name the teams, the week, the score, and what actually happened (from uploader notes, plays shown, and top comments). If the post limits the scope (e.g. "only DynastyTube games"), obey it strictly — only pick from the listed uploads.
- At least TWO answers are long (80-220 words): a ranked top-3/top-5 with a sentence or two of reasoning per pick, or a single case argued across paragraphs. A few more are mid-size (2-4 sentences). Short one-liners belong mostly in the nested replies (agreement, "forgot about that one", "no way, the ___ game was better because ___").
- When a comment discusses an upload, put [tube:ID] right after that sentence (ids from the DYNASTYTUBE list only).
- Casual posts (jokes, shitposts, hot takes with no question) keep the normal board mix: mostly short, one or two mid-size, reddit energy.
PAST SEASONS: this board has been around for the whole dynasty. The DYNASTY TIMELINE, the CAREER GAME LOGS, any PAST season ledger and the TEAMS blocks are this universe's real history — when a thread asks about an earlier season, a player from years ago, or a program's past, answer from those, with the year attached ("Rudnick in 2030 threw for…"). Regulars remember the old days the way real fans do. Never answer a question about a past season with this season's facts, and don't claim you can't remember something those blocks contain.
PLAYER STATS: when a comment talks about a player's game or season, use the real numbers from STANDOUT INDIVIDUAL GAMES and the GAME LOGS ("he went 24/31 for 356 against them") — the receipts are what make an argument land. Never invent a stat line; if a number isn't listed, talk about it without one.
GENERAL: lowercase fine, "lol" fine, not everyone is clever — length comes from having something to say, never from performing. Callbacks must name what actually happened — never a bare year. Never invent results; every fact comes from the data. Reddit-shaped likes. Use only the given usernames as authors.`;

const BOARD_THREAD_ANSWER_SYSTEM = `You write the comment section of a brand-new thread on TheSideline.net, the national college-football board of a video-game dynasty universe (CFB-subreddit culture). The OP is {HANDLE} — an ordinary member (the human player); treat them like any other poster.

${BOARD_ANSWER_RULES}

Return ONLY JSON: [{"author","body","likes":int,"replies":[{"author","body","likes":int}]}] with 8-14 top-level comments; roughly half carry 1-3 nested replies (pile-ons, pushback, real back-and-forth). Top comment 150-2000 likes, the rest 3-600, one mildly downvoted take (-3 to -20).`;

const BOARD_REPLY_SYSTEM = `You write replies to a comment on TheSideline.net, the national college-football board of a video-game dynasty universe (CFB-subreddit culture). The comment marked [THE HUMAN'S NEW COMMENT] is from {HANDLE} — an ordinary member (the human player). Your replies land DIRECTLY UNDER that comment, so they respond to it: quote a fragment with > and answer, agree with a reason, push back with evidence, add what they missed, or drive by.

${BOARD_ANSWER_RULES}

For a reply chain: at least ONE reply engages the human's actual point at length (3-6 sentences, grounded in the ledger/uploads); if the human asked something, answer it properly. Return ONLY JSON: [{"author","body","likes":int,"replies":[{"author","body","likes":int}]}] with 3-6 replies; a reply may carry 0-2 nested replies where another member argues with IT. Likes 1-400.`;

const MORE_COMMENTS_SYSTEM = `You add MORE comments to an existing thread on TheSideline.net, the national college-football board of a video-game dynasty universe (CFB-subreddit culture) — late arrivals who read the whole thread first. The transcript shows every comment with its [#id].

${BOARD_ANSWER_RULES}

New comments must NOT repeat what's already been said: new picks, new angles, rebuttals to specific earlier comments, the "late to this thread but…" effortpost, someone reviving a buried take. Return ONLY JSON: [{"author","body","likes":int,"replyTo":int|null,"replies":[{"author","body","likes":int}]}] with 6-10 new comments. "replyTo" is the [#id] of the existing comment being answered, or null for a new top-level comment — aim for about half each. Late comments get fewer likes (1-300).`;

const MORE_THREADS_SYSTEM = `You write NEW threads for TheSideline.net, the national college-football board of a video-game dynasty universe (CFB-subreddit culture). The board already has the threads listed under EXISTING THREADS — do not repeat those topics.

Write 2-3 fresh threads the board would actually start given the CALENDAR and the season so far: discussion prompts ("what was the best game you watched this year and why"), rankings and power-poll arguments, a player or coach appreciation/criticism thread, "unpopular opinion", conference-bragging, a what-if, a look-ahead. Offseason = retrospectives, awards arguments, way-too-early rankings, portal/coaching chatter. Each thread: a real POPULATION username as OP, a title in reddit style, an OP body of 1-4 sentences (or a short list), and 8-12 top-level comments, roughly half with 1-3 nested replies.

${BOARD_ANSWER_RULES}

Return ONLY JSON: {"threads":[{"title","author","body","upvotes":int,"replies":[{"author","body","likes":int,"replies":[{"author","body","likes":int}]}]}]}. Thread upvotes 60-3000.`;

/** Everything a board member could know about this season — shared by every conversational prompt. */
function boardKnowledge(
  dynastyId: string,
  seasonId: number,
  ctx: NonNullable<ReturnType<typeof buildWeekContext>>,
  /**
   * The thread text being answered. Players, seasons and teams it names are
   * looked up across the WHOLE dynasty, not just this season (a 2038 thread
   * about a 2030 quarterback must find him).
   */
  focusText = '',
): { text: string; tubeIds: Set<number> } {
  const tube = seasonTubeLibrary(dynastyId, seasonId);
  const history = dynastyMemoryText(dynastyId, ctx.seasonYear, focusText);
  const neutral = ctx.neutral
    ? '\n\nNOTE: This dynasty is run by a NEUTRAL COMMISSIONER — no team is "the user\'s team". The board covers the nation.'
    : '';
  return {
    text: `THIS WEEK:\n${JSON.stringify(ctx, null, 1)}${seasonLedger(dynastyId, seasonId, ctx.userTeam)}${seasonStandoutsText(dynastyId, seasonId)}${history}${tube.text}${seasonPhaseNote(seasonId)}${boardMemory(dynastyId)}${neutral}${realHistoryNote(ctx.firstSeasonYear)}${humanFlairLine(dynastyId)}`,
    tubeIds: tube.ids,
  };
}

function rosterPrompt(dynastyId: string): string {
  const population = boardPopulation(dynastyId);
  return population.length ? population.map((a) => `${a.handle} (${a.displayName}): ${a.persona}`).join('\n') : boardCastPrompt();
}

/** The whole thread, nested, with ids — what a late arrival reads before posting. */
function transcriptOf(thread: NetPost, markId?: number): string {
  const lines: string[] = [`[#${thread.id}] ${thread.handle} (OP): ${thread.title}${thread.body ? `\n${thread.body.slice(0, 900)}` : ''}`];
  const walk = (posts: NetPost[], depth: number) => {
    for (const p of posts) {
      if (lines.length >= 140) return;
      const tag = p.id === markId ? ' [THE HUMAN\'S NEW COMMENT]' : p.accountKind === 'user' ? ' [the human member]' : '';
      lines.push(`${'  '.repeat(depth)}[#${p.id}] ${p.handle}${tag} (${p.likes} pts): ${p.body.slice(0, 500)}`);
      walk(p.replies, depth + 1);
    }
  };
  walk(thread.replies, 1);
  return lines.join('\n');
}

function allIdsOf(thread: NetPost): Set<number> {
  const ids = new Set<number>();
  const walk = (posts: NetPost[]) => {
    for (const p of posts) {
      ids.add(p.id);
      walk(p.replies);
    }
  };
  walk(thread.replies);
  return ids;
}

/**
 * Insert drafts under `defaultParent` (a draft's validated replyTo wins),
 * each draft's own replies nested under it. Must run inside
 * withBatchedPersist — lastInsertId dies at the next flush.
 */
function insertDrafts(
  dynastyId: string,
  seasonId: number,
  week: number,
  byHandle: Map<string, NetAccount>,
  defaultParent: number,
  drafts: Draft[],
  tubeIds: Set<number>,
  validReplyTo?: Set<number>,
): number {
  let n = 0;
  for (const d of Array.isArray(drafts) ? drafts : []) {
    const author = resolveHandle(byHandle, d.author);
    if (!author || typeof d.body !== 'string' || !d.body.trim()) continue;
    const parentId = d.replyTo != null && validReplyTo?.has(d.replyTo) ? d.replyTo : defaultParent;
    insertPosts(dynastyId, [
      { seasonId, accountId: author.id, kind: 'reply', parentId, body: sanitizeTubeCitations(d.body, tubeIds), likes: d.likes ?? 0, week },
    ]);
    const id = lastInsertId();
    n += 1;
    if (id === 0) continue;
    for (const r of Array.isArray(d.replies) ? d.replies : []) {
      const child = resolveHandle(byHandle, r.author);
      if (!child || typeof r.body !== 'string' || !r.body.trim()) continue;
      insertPosts(dynastyId, [
        { seasonId, accountId: child.id, kind: 'reply', parentId: id, body: sanitizeTubeCitations(r.body, tubeIds), likes: r.likes ?? 0, week },
      ]);
      n += 1;
    }
  }
  return n;
}

function offlineBoardReplies(): Draft[] {
  return [
    { author: 'OldGold_Stan', body: 'An interesting contribution. I have thoughts, which I will share at length this evening.\n\n— Stan' },
    { author: 'xX_BlitzKing_Xx', body: '>see above post\n\nthis is either genius or the worst thing ever posted here. no in between.' },
  ];
}

async function draftConversation(
  system: string,
  user: string,
  maxTokens: number,
): Promise<{ drafts: Draft[]; engine: 'claude' | 'offline'; message?: string }> {
  if (!hasLiveEngine()) return { drafts: offlineBoardReplies(), engine: 'offline' };
  try {
    const drafts = await generateJson<Draft[]>(system, user, maxTokens);
    return { drafts: Array.isArray(drafts) ? drafts : [], engine: 'claude' };
  } catch (err) {
    return {
      drafts: offlineBoardReplies(),
      engine: 'offline',
      message: err instanceof NetClaudeError ? `${err.message} — used the offline engine instead.` : undefined,
    };
  }
}

export async function createBoardThread(
  dynastyId: string,
  seasonId: number,
  userAccountId: number,
  title: string,
  body: string,
): Promise<NetGenerateResult> {
  const ctx = buildWeekContext(dynastyId, seasonId);
  const week = ctx?.week ?? 0;
  ensureBoardAccounts(dynastyId);
  const threadId = withBatchedPersist(() => {
    insertPosts(dynastyId, [{ seasonId, accountId: userAccountId, kind: 'thread', title, body, week }]);
    return lastInsertId();
  });
  if (threadId === 0) return { ok: false, engine: 'offline', message: 'Could not create the thread.', postsAdded: 0 };

  const userHandle = getAccounts(dynastyId).find((a) => a.id === userAccountId)?.handle ?? 'you';
  const knowledge = ctx ? boardKnowledge(dynastyId, seasonId, ctx, `${title}\n${body}`) : { text: '', tubeIds: new Set<number>() };
  const { drafts, engine, message } = await draftConversation(
    BOARD_THREAD_ANSWER_SYSTEM.replace('{HANDLE}', userHandle),
    `USERNAMES:\n${rosterPrompt(dynastyId)}\n\n${knowledge.text}\n\nTHE NEW THREAD:\n${userHandle} (OP): ${title}\n${body}`,
    10000,
  );
  const byHandle = new Map(getAccounts(dynastyId).map((a) => [a.handle, a]));
  const added = withBatchedPersist(() => 1 + insertDrafts(dynastyId, seasonId, week, byHandle, threadId, drafts, knowledge.tubeIds));
  return { ok: true, engine, message, postsAdded: added };
}

/**
 * The human comments in a thread — at the top level, or directly under any
 * comment (`parentId`). Bot replies nest UNDER the human's comment, so the
 * answer is visibly an answer, the inbox lights up, and nothing waits a week.
 */
export async function replyToBoardThread(
  dynastyId: string,
  seasonId: number,
  userAccountId: number,
  threadId: number,
  body: string,
  parentId?: number | null,
): Promise<NetGenerateResult> {
  const before = getThread(dynastyId, threadId);
  if (!before) return { ok: false, engine: 'offline', message: 'That thread no longer exists.', postsAdded: 0 };
  const ctx = buildWeekContext(dynastyId, seasonId);
  const week = ctx?.week ?? before.week;
  const anchor = parentId != null && allIdsOf(before).has(parentId) ? parentId : threadId;

  const userPostId = withBatchedPersist(() => {
    insertPosts(dynastyId, [{ seasonId, accountId: userAccountId, kind: 'reply', parentId: anchor, body, week }]);
    return lastInsertId();
  });
  if (userPostId === 0) return { ok: false, engine: 'offline', message: 'Could not post the comment.', postsAdded: 0 };

  const thread = getThread(dynastyId, threadId) ?? before;
  const userHandle = getAccounts(dynastyId).find((a) => a.id === userAccountId)?.handle ?? 'you';
  const knowledge = ctx ? boardKnowledge(dynastyId, seasonId, ctx, transcriptOf(thread)) : { text: '', tubeIds: new Set<number>() };
  const { drafts, engine, message } = await draftConversation(
    BOARD_REPLY_SYSTEM.replace('{HANDLE}', userHandle),
    `USERNAMES:\n${rosterPrompt(dynastyId)}\n\n${knowledge.text}\n\nTHE THREAD (nested, with ids):\n${transcriptOf(thread, userPostId)}`,
    5000,
  );
  const byHandle = new Map(getAccounts(dynastyId).map((a) => [a.handle, a]));
  const added = withBatchedPersist(() => 1 + insertDrafts(dynastyId, seasonId, week, byHandle, userPostId, drafts, knowledge.tubeIds));
  return { ok: true, engine, message, postsAdded: added };
}

/** "Load more comments": late arrivals read the whole thread and add to it — top-level and replies alike. */
export async function generateMoreThreadComments(
  dynastyId: string,
  seasonId: number,
  threadId: number,
): Promise<NetGenerateResult> {
  const thread = getThread(dynastyId, threadId);
  if (!thread) return { ok: false, engine: 'offline', message: 'That thread no longer exists.', postsAdded: 0 };
  if (!hasLiveEngine()) {
    return { ok: false, engine: 'offline', message: 'Loading more comments needs the live engine — add your Claude API key on the Feed page.', postsAdded: 0 };
  }
  const ctx = buildWeekContext(dynastyId, seasonId);
  if (!ctx) return { ok: false, engine: 'offline', message: 'No synced data for this season yet.', postsAdded: 0 };
  const knowledge = boardKnowledge(dynastyId, seasonId, ctx, transcriptOf(thread));
  let drafts: Draft[];
  try {
    drafts = await generateJson<Draft[]>(
      MORE_COMMENTS_SYSTEM,
      `USERNAMES:\n${rosterPrompt(dynastyId)}\n\n${knowledge.text}\n\nTHE THREAD SO FAR (nested, with ids):\n${transcriptOf(thread)}`,
      9000,
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, engine: 'offline', message: `Couldn't load more comments: ${msg}`, postsAdded: 0 };
  }
  const byHandle = new Map(getAccounts(dynastyId).map((a) => [a.handle, a]));
  const valid = allIdsOf(thread);
  // Late arrivals post in the thread's own week — they're continuing that conversation.
  const added = withBatchedPersist(() =>
    insertDrafts(dynastyId, seasonId, thread.week, byHandle, threadId, Array.isArray(drafts) ? drafts : [], knowledge.tubeIds, valid),
  );
  return { ok: true, engine: 'claude', message: added ? undefined : 'Nobody had anything new to say — try again.', postsAdded: added };
}

/** "Load more threads": fresh discussion threads that fit the calendar, never repeating what's already up. */
export async function generateMoreBoardThreads(dynastyId: string, seasonId: number): Promise<NetGenerateResult> {
  if (!hasLiveEngine()) {
    return { ok: false, engine: 'offline', message: 'Loading more threads needs the live engine — add your Claude API key on the Feed page.', postsAdded: 0 };
  }
  const ctx = buildWeekContext(dynastyId, seasonId);
  if (!ctx) return { ok: false, engine: 'offline', message: 'No synced data for this season yet.', postsAdded: 0 };
  await ensurePopulation(dynastyId, [ctx.userTeam, ...ctx.teamsInTheNews].filter(Boolean));
  ensureBoardAccounts(dynastyId);
  const knowledge = boardKnowledge(dynastyId, seasonId, ctx);
  const existing = getThreads(dynastyId, seasonId)
    .slice(0, 60)
    .map((t) => `- ${t.title}`)
    .join('\n');

  let threads: ModelThread[];
  try {
    const out = await generateJson<{ threads: ModelThread[] }>(
      MORE_THREADS_SYSTEM,
      `POPULATION (usernames):\n${rosterPrompt(dynastyId)}\n\n${knowledge.text}\n\nEXISTING THREADS (don't repeat these topics):\n${existing || '(none yet)'}`,
      14000,
    );
    threads = Array.isArray(out?.threads) ? out.threads : [];
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, engine: 'offline', message: `Couldn't load more threads: ${msg}`, postsAdded: 0 };
  }

  const byHandle = new Map(getAccounts(dynastyId).map((a) => [a.handle, a]));
  const added = withBatchedPersist(() => {
    let n = 0;
    for (const t of threads) {
      const author = resolveHandle(byHandle, t.author);
      if (!author || !t.title?.trim()) continue;
      insertPosts(dynastyId, [
        {
          seasonId,
          accountId: author.id,
          kind: 'thread',
          title: t.title,
          body: sanitizeTubeCitations(t.body ?? '', knowledge.tubeIds),
          likes: t.upvotes ?? 300,
          week: ctx.week,
        },
      ]);
      const threadId = lastInsertId();
      n += 1;
      if (threadId === 0) continue;
      n += insertDrafts(dynastyId, seasonId, ctx.week, byHandle, threadId, (t.replies ?? []) as Draft[], knowledge.tubeIds);
    }
    return n;
  });
  return { ok: true, engine: 'claude', postsAdded: added };
}
