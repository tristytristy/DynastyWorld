import { getCurrentSeason, getDynastyById, getSeasonById, getSeasonsByDynasty, getSnapshot } from './helpers';
import { getLeagueScores } from './getLeagueScores';
import { postseasonFromGames, readYearRowPostseason } from '../shared/yearRowPostseason';
import { isFcsPool } from '../shared/fcsPool';
import type { TeamHistoryData } from '../extractors/extract-team-history';
import type { TeamHistoryView } from '../shared/types';

/**
 * One program's history — all-time résumé, season-by-season, and the record
 * book. Works for ANY school, which is the point: the History page used to have
 * nothing to say about a team the user wasn't coaching.
 *
 * Read from the `teamHistory` snapshot, so it needs a sync taken with this
 * version onward. Seasons synced before it return null and the page says so
 * rather than rendering an empty program.
 */
export function getTeamHistory(
  dynastyId: string,
  teamIndex: number,
  seasonId?: number,
): TeamHistoryView | null {
  if (isFcsPool(teamIndex)) return null;

  const dynasty = getDynastyById(dynastyId);
  if (!dynasty) return null;

  const season = seasonId !== undefined ? getSeasonById(seasonId) : getCurrentSeason(dynastyId);
  if (!season || season.dynastyId !== dynastyId) return null;

  const all = getSnapshot<TeamHistoryData[]>(season.id, 'teamHistory');
  if (!all) return null;

  const entry = all.find((t) => t.teamIndex === teamIndex);
  if (!entry) return null;

  const allTime = entry.allTime;
  const seasonIdByYear = new Map(getSeasonsByDynasty(dynastyId).map((s) => [s.seasonYear, s.id]));
  return {
    teamIndex: entry.teamIndex,
    teamName: entry.teamName,
    yearSchoolEstablished: entry.yearSchoolEstablished,
    yearProgramStarted: entry.yearProgramStarted,
    allTime,
    /*
      Newest first, and only years the program actually played. The save
      pre-allocates the CURRENT season's row before a game is played (0-0), and
      showing that as a season would read as a winless year — so a row with no
      games and no postseason result is dropped until it means something.
    */
    seasons: entry.seasons
      .filter(
        (s) =>
          s.wins + s.losses + s.ties > 0 ||
          s.nationalResult !== null ||
          s.semiFinalResult !== null ||
          s.quarterFinalResult !== null ||
          s.firstRoundResult !== null,
      )
      .map((s) => ({ ...s, postseasonLabel: postseasonLabelFor(dynastyId, s, entry.teamIndex, entry.teamName, seasonIdByYear) })),
    careerRecords: entry.careerRecords,
    seasonRecords: entry.seasonRecords,
  };
}

/**
 * What the program's postseason actually was that year. The archive's own
 * games win when it has that season's schedule ("Alamo Bowl — Win"); without
 * them the save's year-row is read through readYearRowPostseason, because its
 * "first round" slot holds ordinary bowls as well as CFP first-round games.
 */
function postseasonLabelFor(
  dynastyId: string,
  s: TeamHistoryData['seasons'][number],
  teamIndex: number,
  teamName: string,
  seasonIdByYear: Map<number, number>,
): string | null {
  const seasonId = seasonIdByYear.get(s.year);
  const games = seasonId !== undefined ? getLeagueScores(dynastyId, seasonId)?.games ?? [] : [];
  const mine = games
    .filter(
      (g) =>
        g.homeScore !== null &&
        g.awayScore !== null &&
        (g.homeTeamIndex === teamIndex || g.awayTeamIndex === teamIndex || g.homeTeamName === teamName || g.awayTeamName === teamName),
    )
    .map((g) => {
      const home = g.homeTeamIndex === teamIndex || g.homeTeamName === teamName;
      const us = (home ? g.homeScore : g.awayScore)!;
      const them = (home ? g.awayScore : g.homeScore)!;
      return { bowlName: g.bowlName, isNationalChampionship: g.isNationalChampionship, week: g.week, result: (us > them ? 'W' : us < them ? 'L' : 'T') as 'W' | 'L' | 'T' };
    });
  return (postseasonFromGames(mine) ?? readYearRowPostseason(s)).label;
}
