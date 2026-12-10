import { getSeasonsByDynasty, getSnapshot } from '../../database/helpers';
import { getLeagueHistory } from '../../database/getLeagueHistory';
import { getLeagueScores } from '../../database/getLeagueScores';
import { seasonLedger } from './seasonDigest';
import { dynastyPerformances, mentionedPlayers, playerGameLogsText, seasonStandoutsText, statLine, type GamePerformance } from './playerGames';
import type { TeamHistoryData } from '../../extractors/extract-team-history';
import { asksAboutRecords, recordBookText } from '../../database/getRecordBook';

/**
 * THE WHOLE DYNASTY, FOR EVERY CONVERSATION (user report, 2026-12-10): in
 * 2038, a Board thread asking about UTSA QB Dan Rudnick's 2030 season got
 * replies that talked around him — every Board lookup was scoped to the
 * CURRENT season, so a 2030 player matched nothing and the commenters fell
 * back on 2038 facts. The Historian already read the whole archive; now the
 * Net's commenters do too, targeted by what the thread is actually about:
 *
 *   always            a one-line-per-year dynasty timeline (champion, Heisman)
 *   a named player    his game-by-game career across EVERY season, with totals
 *   a named season    that year's results ledger and standout games
 *   a named team      its year-by-year record and its best games of the dynasty
 *   "record" talk     the computed dynasty record book (and named programs' books)
 */

/** One line per archived season — the shared memory every regular has. */
export function dynastyTimelineText(dynastyId: string): string {
  const rows = getLeagueHistory(dynastyId).timeline.filter((r) => r.nationalChampion);
  if (!rows.length) return '';
  const lines = [...rows]
    .sort((a, b) => a.seasonYear - b.seasonYear)
    .map((r) => {
      const c = r.nationalChampion!;
      const final = r.runnerUp ? ` def. ${r.runnerUp.teamName}${c.score || r.runnerUp.score ? ` ${c.score}-${r.runnerUp.score}` : ''}` : '';
      return `${r.seasonYear}: ${c.teamName} (${c.wins}-${c.losses})${final}${r.heisman ? `; Heisman: ${r.heisman}` : ''}`;
    });
  return `\n\nDYNASTY TIMELINE (every season in this universe so far — national champion and Heisman):\n${lines.join('\n')}`;
}

/** Seasons the text names: "2030", "the 2031 season", "last year" (relative to the current season). */
function mentionedSeasons(text: string, dynastyId: string, currentYear: number): { id: number; year: number }[] {
  const seasons = getSeasonsByDynasty(dynastyId).filter((s) => s.hasFullData);
  const years = new Set<number>();
  for (const m of text.matchAll(/\b(19[5-9]\d|20\d\d)\b/g)) years.add(Number(m[1]));
  if (/\b(last|previous) (year|season)\b/i.test(text)) years.add(currentYear - 1);
  if (/\btwo (years|seasons) ago\b/i.test(text)) years.add(currentYear - 2);
  return seasons
    .filter((s) => years.has(s.seasonYear) && s.seasonYear !== currentYear)
    .sort((a, b) => a.seasonYear - b.seasonYear)
    .slice(0, 3)
    .map((s) => ({ id: s.id, year: s.seasonYear }));
}

const norm = (s: string) => ` ${s.toLowerCase().replace(/[^a-z0-9& ]/g, ' ').replace(/\s+/g, ' ').trim()} `;

/** Teams the text names, matched on whole words ("UTSA", "Texas State" — never "Texas" inside "Texas State"). */
function mentionedTeams(text: string, perfs: GamePerformance[]): string[] {
  const hay = norm(text);
  const teams = [...new Set(perfs.map((p) => p.team))].filter((t) => t.length >= 3);
  // Longest names first so "Texas State" claims its words before "Texas" can.
  const found: string[] = [];
  let remaining = hay;
  for (const team of teams.sort((a, b) => b.length - a.length)) {
    const needle = norm(team);
    if (remaining.includes(needle)) {
      found.push(team);
      remaining = remaining.split(needle).join(' ');
    }
  }
  return found.slice(0, 3);
}

/**
 * A team's postseason games in one season, from the scoreboard: "Alamo Bowl W
 * 39-27 vs Houston; CFP First Round L 23-31 vs Indiana". Null when that season
 * has no schedule snapshot.
 */
function postseasonFromScores(dynastyId: string, seasonId: number | undefined, team: string): string | null {
  if (seasonId === undefined) return null;
  const scores = getLeagueScores(dynastyId, seasonId);
  if (!scores) return null;
  return scores.games
    .filter((g) => (g.bowlName || g.isNationalChampionship) && g.homeScore !== null && g.awayScore !== null && (g.homeTeamName === team || g.awayTeamName === team))
    .sort((a, b) => a.week - b.week)
    .map((g) => {
      const home = g.homeTeamName === team;
      const us = (home ? g.homeScore : g.awayScore)!;
      const them = (home ? g.awayScore : g.homeScore)!;
      return `${g.isNationalChampionship ? 'National Championship' : g.bowlName} ${us > them ? 'W' : us < them ? 'L' : 'T'} ${us}-${them} vs ${home ? g.awayTeamName : g.homeTeamName}`;
    })
    .join('; ');
}

/**
 * A team's dynasty years from the save's own program history: record, rank,
 * titles, postseason.
 *
 * The save files a team's FIRST postseason game under "first round" whether it
 * was the CFP first round or an ordinary bowl (measured, 2026-12-10: Akron's
 * Salute to Veterans Bowl loss, Alabama's Gasparilla win and Texas State's
 * Alamo win all sit in firstRoundResult). So postseason games come from the
 * scoreboard by name; the save's fields are only a fallback, and there the
 * first-round slot is called what it is — "first postseason game".
 */
export function teamHistoryText(dynastyId: string, team: string, dynastyYears: Set<number>): string {
  const seasons = getSeasonsByDynasty(dynastyId);
  const newest = seasons.filter((s) => s.hasFullData).sort((a, b) => b.seasonYear - a.seasonYear)[0];
  const history = newest ? getSnapshot<TeamHistoryData[]>(newest.id, 'teamHistory') ?? [] : [];
  const program = history.find((t) => t.teamName === team);
  if (!program) return '';
  const seasonIdByYear = new Map(seasons.map((s) => [s.seasonYear, s.id]));
  const rows = program.seasons
    .filter((y) => dynastyYears.has(y.year) && y.wins + y.losses > 0)
    .sort((a, b) => a.year - b.year)
    .map((y) => {
      const games = postseasonFromScores(dynastyId, seasonIdByYear.get(y.year), team);
      const fallback = y.nationalResult
        ? `national championship ${y.nationalResult === 'Win' ? 'WON' : 'lost'}`
        : y.semiFinalResult
          ? `CFP semifinal ${y.semiFinalResult === 'Win' ? 'won' : 'lost'}`
          : y.quarterFinalResult
            ? `CFP quarterfinal ${y.quarterFinalResult === 'Win' ? 'won' : 'lost'}`
            : y.firstRoundResult
              ? `first postseason game (bowl or CFP first round) ${y.firstRoundResult === 'Win' ? 'won' : 'lost'}`
              : '';
      const post = games === null ? fallback : games ? `postseason: ${games}` : 'no postseason';
      return `${y.year}: ${y.wins}-${y.losses} (${y.conferenceWins}-${y.conferenceLosses} ${y.conferenceName})${y.finalMediaRank ? `, final #${y.finalMediaRank}` : ''}${y.wonConferenceChampionship ? ', conference champions' : ''}${post ? `, ${post}` : ''}${y.coachName ? ` — coach ${y.coachName}` : ''}`;
    });
  return rows.length ? `${team} by season:\n${rows.join('\n')}` : '';
}

/**
 * Everything from the whole dynasty that the given conversation text calls
 * for, plus the always-on timeline. `focusText` is the thread / post being
 * answered; empty means timeline only.
 */
export function dynastyMemoryText(dynastyId: string, currentSeasonYear: number, focusText = ''): string {
  const timeline = dynastyTimelineText(dynastyId);
  if (!focusText.trim()) return timeline;

  const all = dynastyPerformances(dynastyId);
  const blocks: string[] = [timeline];

  const named = mentionedPlayers(focusText, all, 6);
  blocks.push(
    playerGameLogsText(
      named,
      all,
      'CAREER GAME LOGS FOR PLAYERS THIS CONVERSATION NAMES (every game across the whole dynasty, with season totals — real box scores; use them):',
    ),
  );

  for (const s of mentionedSeasons(focusText, dynastyId, currentSeasonYear)) {
    blocks.push(seasonLedger(dynastyId, s.id).replace('SEASON LEDGER (', `SEASON LEDGER — a PAST season (`));
    blocks.push(seasonStandoutsText(dynastyId, s.id, 16));
  }

  const dynastyYears = new Set(getSeasonsByDynasty(dynastyId).map((s) => s.seasonYear));
  const teams = mentionedTeams(focusText, all);
  const teamBlocks = teams.map((team) => {
    const best = all
      .filter((p) => p.team === team)
      .sort((a, b) => b.impact - a.impact)
      .slice(0, 10)
      .map((p) => `  ${p.seasonYear} Wk ${p.week}${p.bowlName ? ` (${p.bowlName})` : ''}: ${p.name} (${p.position}) vs ${p.opponent} [${p.result}] — ${statLine(p)}`);
    const history = teamHistoryText(dynastyId, team, dynastyYears);
    return [history, best.length ? `${team}'s best individual games of the dynasty:\n${best.join('\n')}` : ''].filter(Boolean).join('\n');
  });
  if (teamBlocks.some(Boolean)) {
    blocks.push(`\n\nTEAMS THIS CONVERSATION NAMES (their whole dynasty history):\n${teamBlocks.filter(Boolean).join('\n\n')}`);
  }

  // "Is that a record?" / "most TDs ever": hand over the computed book
  // instead of letting the thread guess. Named programs get their own top 2.
  if (asksAboutRecords(focusText)) {
    blocks.push(recordBookText(dynastyId, 3));
    for (const team of teams.slice(0, 2)) blocks.push(recordBookText(dynastyId, 2, team));
  }

  return blocks.filter(Boolean).join('');
}
