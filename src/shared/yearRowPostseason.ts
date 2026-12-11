import { CFP_FIRST_ROUND, CFP_QUARTERFINAL, CFP_SEMIFINAL } from './cfpBowls';

/**
 * READING THE SAVE'S POSTSEASON FIELDS HONESTLY (user report, 2026-12-10).
 *
 * A program's year-row (TeamHistory season) carries four results: first round,
 * quarterfinal, semifinal, national. The first one is NOT the CFP first round.
 * The save files a team's FIRST postseason game there, whether it was the CFP
 * first round or an ordinary bowl. Measured on a real save's 2026: Akron's
 * Salute to Veterans Bowl loss, Alabama's Gasparilla win and Texas State's
 * Alamo win all sit in `firstRoundResult`, right next to Indiana's real CFP
 * first-round win. The raw value is only "Win"/"Loss"; nothing marks which.
 *
 * What CAN be known from the row alone:
 *  - a quarterfinal, semifinal or national result is the playoff;
 *  - a first-round WIN with no quarterfinal after it is a bowl, because every
 *    CFP first-round winner plays a quarterfinal;
 *  - a first-round LOSS with nothing after it is a bowl OR a CFP first-round
 *    loss. Unknowable from the row; the schedule settles it when the archive
 *    has that season's games, and callers should prefer it.
 *
 * The rule assumes a CLOSED season (year-rows are final once the year ends).
 */

export interface YearRowResults {
  firstRoundResult: string | null;
  quarterFinalResult: string | null;
  semiFinalResult: string | null;
  nationalResult: string | null;
}

export interface YearRowPostseason {
  /** true = made the CFP; false = didn't; null = can't tell from the row (bowl or CFP first-round loss). */
  playoff: boolean | null;
  /** Human label for the furthest game, or null when there was no postseason. */
  label: string | null;
}

const isWin = (raw: string) => /win/i.test(raw);
const word = (raw: string) => (isWin(raw) ? 'Win' : /loss|lose|lost/i.test(raw) ? 'Loss' : raw.replace(/_/g, ' '));

export function readYearRowPostseason(row: YearRowResults): YearRowPostseason {
  if (row.nationalResult) return { playoff: true, label: `National Championship — ${word(row.nationalResult)}` };
  if (row.semiFinalResult) return { playoff: true, label: `${CFP_SEMIFINAL} — ${word(row.semiFinalResult)}` };
  if (row.quarterFinalResult) return { playoff: true, label: `${CFP_QUARTERFINAL} — ${word(row.quarterFinalResult)}` };
  if (row.firstRoundResult) {
    return isWin(row.firstRoundResult)
      ? { playoff: false, label: 'Bowl game — Win' }
      : { playoff: null, label: `Bowl or ${CFP_FIRST_ROUND} — ${word(row.firstRoundResult)}` };
  }
  return { playoff: false, label: null };
}

/** The furthest postseason game from a season's actual games — the authoritative answer when the archive has them. */
export function postseasonFromGames(
  games: { bowlName: string | null; isNationalChampionship: boolean; week: number; result: 'W' | 'L' | 'T' }[],
): YearRowPostseason | null {
  const post = games.filter((g) => g.bowlName || g.isNationalChampionship).sort((a, b) => b.week - a.week);
  if (!post.length) return null;
  const last = post[0];
  const name = last.isNationalChampionship ? 'National Championship' : last.bowlName!;
  const playoff = post.some((g) => g.isNationalChampionship || g.bowlName === CFP_FIRST_ROUND || g.bowlName === CFP_QUARTERFINAL || g.bowlName === CFP_SEMIFINAL);
  return { playoff, label: `${name} — ${last.result === 'W' ? 'Win' : last.result === 'L' ? 'Loss' : 'Tie'}` };
}
