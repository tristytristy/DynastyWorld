import { getDynastyById, getSeasonsByDynasty } from './helpers';
import { getLeagueScores } from './getLeagueScores';
import { getSeasonOverview } from './getSeasonOverview';
import { seasonPerformances, type GamePerformance } from '../main/net/playerGames';

/**
 * DYNASTY RECORD BOOK (user pick, 2026-12-10). The save's own NCAA record
 * book (NcaaRecords) holds one holder per stat, mostly real-world history.
 * This one is COMPUTED from every box score the archive holds — every game
 * of every synced season — so it ranks the dynasty era top-10 deep, can be
 * cut to one program ("UTSA's record book"), and knows which marks fell
 * this season, which is what lets the Board and Feed react when one does.
 *
 * Nothing new is stored: it derives from the `gamelog` and score snapshots
 * the sync already writes, through the same cached `seasonPerformances`
 * join the Historian uses.
 */

export type RecordScope = 'game' | 'season' | 'career' | 'teamGame' | 'teamSeason';

export interface RecordEntry {
  rank: number;
  value: number;
  /** Player name, or the team for team records. */
  name: string;
  playerId: number | null;
  position: string | null;
  team: string;
  /** The player's team index in that season (null for team records). */
  teamIndex: number | null;
  /** The season it happened (career: the player's latest season). */
  seasonYear: number;
  /** For opening the player card from the row. */
  seasonId: number | null;
  /** "vs Texas A&M · W 63-17 · Wk 1", "15 games", "2028–2031 · 48 games". */
  detail: string;
  /** Set in the newest season (career: still active then). */
  current: boolean;
}

export interface RecordCategory {
  key: string;
  label: string;
  scope: RecordScope;
  /** Lower is better (fewest points allowed). */
  ascending: boolean;
  entries: RecordEntry[];
}

export interface RecordAlert {
  scope: RecordScope;
  categoryKey: string;
  categoryLabel: string;
  /** 'dynasty' = the whole league's book; 'program' = the user's team's book only. */
  book: 'dynasty' | 'program';
  holder: string;
  position: string | null;
  team: string;
  value: number;
  /** Week the mark fell (a season/career total: the week it crossed the old one). */
  week: number;
  context: string;
  previous: { holder: string; team: string; value: number; seasonYear: number };
}

export interface RecordBookView {
  /** Years with box scores, oldest first. */
  seasons: number[];
  currentSeasonYear: number | null;
  /** Null in neutral-commissioner dynasties. */
  userTeam: string | null;
  /** The program filter applied, or null for the whole league. */
  team: string | null;
  teams: string[];
  categories: RecordCategory[];
  /** Records set in the newest season — the dynasty's book, plus the user's program book. */
  newRecords: RecordAlert[];
}

/* ─────────────────────────── stat definitions ─────────────────────────── */

type PlayerScope = 'game' | 'season' | 'career';

interface PlayerStat {
  key: string;
  label: string;
  f: (p: GamePerformance) => number;
  /** Game-only stats (longest plays) don't sum into seasons. */
  gameOnly?: boolean;
}

const tackles = (p: GamePerformance) => (p.defense ? p.defense.tackles + p.defense.assistedTackles : 0);
const totalTDs = (p: GamePerformance) =>
  (p.offense ? p.offense.passTDs + p.offense.rushTDs + p.offense.receivingTDs : 0) + (p.defense?.interceptionTDs ?? 0);

export const PLAYER_STATS: PlayerStat[] = [
  { key: 'passYards', label: 'Passing yards', f: (p) => p.offense?.passYards ?? 0 },
  { key: 'passTDs', label: 'Passing touchdowns', f: (p) => p.offense?.passTDs ?? 0 },
  { key: 'completions', label: 'Completions', f: (p) => p.offense?.passCompletions ?? 0 },
  { key: 'rushYards', label: 'Rushing yards', f: (p) => p.offense?.rushYards ?? 0 },
  { key: 'rushTDs', label: 'Rushing touchdowns', f: (p) => p.offense?.rushTDs ?? 0 },
  { key: 'receptions', label: 'Receptions', f: (p) => p.offense?.receptions ?? 0 },
  { key: 'receivingYards', label: 'Receiving yards', f: (p) => p.offense?.receivingYards ?? 0 },
  { key: 'receivingTDs', label: 'Receiving touchdowns', f: (p) => p.offense?.receivingTDs ?? 0 },
  { key: 'totalOffense', label: 'Total offense (pass + rush yds)', f: (p) => (p.offense ? p.offense.passYards + p.offense.rushYards : 0) },
  { key: 'scrimmage', label: 'Scrimmage yards (rush + rec)', f: (p) => (p.offense ? p.offense.rushYards + p.offense.receivingYards : 0) },
  { key: 'totalTDs', label: 'Total touchdowns', f: totalTDs },
  { key: 'tackles', label: 'Tackles', f: tackles },
  { key: 'tfl', label: 'Tackles for loss', f: (p) => p.defense?.tacklesForLoss ?? 0 },
  { key: 'sacks', label: 'Sacks', f: (p) => p.defense?.sacks ?? 0 },
  { key: 'interceptions', label: 'Interceptions', f: (p) => p.defense?.interceptions ?? 0 },
  { key: 'forcedFumbles', label: 'Forced fumbles', f: (p) => p.defense?.forcedFumbles ?? 0 },
  { key: 'pickSixes', label: 'Pick-sixes', f: (p) => p.defense?.interceptionTDs ?? 0 },
  { key: 'longPass', label: 'Longest pass', f: (p) => p.offense?.passLongest ?? 0, gameOnly: true },
  { key: 'longRush', label: 'Longest run', f: (p) => p.offense?.rushLongest ?? 0, gameOnly: true },
  { key: 'longRec', label: 'Longest reception', f: (p) => p.offense?.receivingLongest ?? 0, gameOnly: true },
];

/** One team's side of one played game. */
interface TeamGame {
  seasonYear: number;
  seasonId: number;
  week: number;
  gameId: number;
  team: string;
  opponent: string;
  pointsFor: number;
  pointsAgainst: number;
  bowlName: string | null;
  yards: number;
  passYards: number;
  rushYards: number;
}

interface TeamSeason {
  seasonYear: number;
  seasonId: number;
  team: string;
  games: TeamGame[];
}

interface TeamStat<T> {
  key: string;
  label: string;
  f: (row: T) => number;
  ascending?: boolean;
  /** Rows that don't qualify (too few games for a per-game rate). */
  qualifies?: (row: T) => boolean;
  /** Eligible for "record broken" alerts (cumulative season stats only). */
  alert?: boolean;
}

const TEAM_GAME_STATS: TeamStat<TeamGame>[] = [
  { key: 'teamPoints', label: 'Points scored', f: (g) => g.pointsFor, alert: true },
  { key: 'teamMargin', label: 'Margin of victory', f: (g) => g.pointsFor - g.pointsAgainst, alert: true },
  { key: 'teamCombined', label: 'Combined points (both teams)', f: (g) => g.pointsFor + g.pointsAgainst },
  { key: 'teamYards', label: 'Total yards (team)', f: (g) => g.yards, alert: true },
  { key: 'teamPassYards', label: 'Passing yards (team)', f: (g) => g.passYards },
  { key: 'teamRushYards', label: 'Rushing yards (team)', f: (g) => g.rushYards },
];

const wins = (s: TeamSeason) => s.games.filter((g) => g.pointsFor > g.pointsAgainst).length;
const pf = (s: TeamSeason) => s.games.reduce((n, g) => n + g.pointsFor, 0);
const pa = (s: TeamSeason) => s.games.reduce((n, g) => n + g.pointsAgainst, 0);

const TEAM_SEASON_STATS: TeamStat<TeamSeason>[] = [
  { key: 'seasonWins', label: 'Wins', f: wins, alert: true },
  { key: 'seasonPoints', label: 'Points scored', f: pf, alert: true },
  { key: 'seasonPPG', label: 'Points per game (min. 8 games)', f: (s) => round1(pf(s) / s.games.length), qualifies: (s) => s.games.length >= 8 },
  {
    key: 'seasonFewestAllowed',
    label: 'Fewest points allowed per game (min. 10 games)',
    f: (s) => round1(pa(s) / s.games.length),
    ascending: true,
    qualifies: (s) => s.games.length >= 10,
  },
  { key: 'seasonDiff', label: 'Point differential', f: (s) => pf(s) - pa(s) },
  { key: 'seasonYards', label: 'Total yards (team)', f: (s) => s.games.reduce((n, g) => n + g.yards, 0), alert: true },
];

const round1 = (n: number) => Math.round(n * 10) / 10;

/* ─────────────────────────────── data ─────────────────────────────── */

interface Archive {
  perfs: GamePerformance[];
  teamGames: TeamGame[];
  years: number[];
  seasonIdByYear: Map<number, number>;
}

/* Rebuilt only when a season is re-synced (extractedAt changes). */
let archiveCache: { dynastyId: string; stamp: string; archive: Archive } | null = null;

function loadArchive(dynastyId: string): Archive {
  const seasons = getSeasonsByDynasty(dynastyId)
    .filter((s) => s.hasFullData)
    .sort((a, b) => a.seasonYear - b.seasonYear);
  const stamp = seasons.map((s) => `${s.id}:${s.extractedAt}`).join('|');
  if (archiveCache && archiveCache.dynastyId === dynastyId && archiveCache.stamp === stamp) return archiveCache.archive;

  const perfs: GamePerformance[] = [];
  const teamGames: TeamGame[] = [];
  const years: number[] = [];
  const seasonIdByYear = new Map<number, number>();
  for (const season of seasons) {
    const seasonPerfs = seasonPerformances(dynastyId, season.id);
    if (!seasonPerfs.length) continue; // no box scores this season
    years.push(season.seasonYear);
    seasonIdByYear.set(season.seasonYear, season.id);
    perfs.push(...seasonPerfs);

    const yards = new Map<string, { pass: number; rush: number }>();
    for (const p of seasonPerfs) {
      if (!p.offense) continue;
      const k = `${p.gameId}|${p.team}`;
      const y = yards.get(k) ?? { pass: 0, rush: 0 };
      y.pass += p.offense.passYards;
      y.rush += p.offense.rushYards;
      yards.set(k, y);
    }
    for (const g of getLeagueScores(dynastyId, season.id)?.games ?? []) {
      if (g.homeScore === null || g.awayScore === null) continue;
      const bowlName = g.isNationalChampionship ? 'National Championship' : g.bowlName;
      for (const home of [true, false]) {
        const team = home ? g.homeTeamName : g.awayTeamName;
        const y = yards.get(`${g.gameId}|${team}`) ?? { pass: 0, rush: 0 };
        teamGames.push({
          seasonYear: season.seasonYear,
          seasonId: season.id,
          week: g.week,
          gameId: g.gameId,
          team,
          opponent: home ? g.awayTeamName : g.homeTeamName,
          pointsFor: home ? g.homeScore : g.awayScore,
          pointsAgainst: home ? g.awayScore : g.homeScore,
          bowlName,
          yards: y.pass + y.rush,
          passYards: y.pass,
          rushYards: y.rush,
        });
      }
    }
  }
  const archive = { perfs, teamGames, years, seasonIdByYear };
  archiveCache = { dynastyId, stamp, archive };
  return archive;
}

/* ───────────────────────────── aggregation ───────────────────────────── */

const playerKey = (p: GamePerformance) => `${p.playerId}|${p.name}`;
const when = (week: number, bowlName: string | null) => `Wk ${week}${bowlName ? ` (${bowlName})` : ''}`;

interface Agg {
  key: string;
  games: GamePerformance[];
}

function groupBy(perfs: GamePerformance[], key: (p: GamePerformance) => string): Agg[] {
  const map = new Map<string, GamePerformance[]>();
  for (const p of perfs) {
    const k = key(p);
    const list = map.get(k);
    if (list) list.push(p);
    else map.set(k, [p]);
  }
  return [...map.entries()].map(([k, games]) => ({ key: k, games }));
}

/** Top-N with shared ranks for ties (two 7s are both #3; the next is #5). */
function ranked<T>(rows: T[], value: (r: T) => number, ascending: boolean, limit: number): { row: T; rank: number; value: number }[] {
  const scored = rows.map((row) => ({ row, value: value(row) })).filter((r) => (ascending ? r.value >= 0 : r.value > 0));
  scored.sort((a, b) => (ascending ? a.value - b.value : b.value - a.value));
  const top = scored.slice(0, limit);
  return top.map((r, i) => ({ ...r, rank: top.findIndex((x) => x.value === r.value) + 1 || i + 1 }));
}

const latest = (games: GamePerformance[]) => games.reduce((a, b) => (b.seasonYear > a.seasonYear || (b.seasonYear === a.seasonYear && b.week > a.week) ? b : a));
const teamsOf = (games: GamePerformance[]) => [...new Set(games.map((g) => g.team))].join(' / ');

function playerCategories(
  perfs: GamePerformance[],
  currentYear: number | null,
  seasonIdByYear: Map<number, number>,
  limit: number,
  only?: { scope: PlayerScope; key: string },
): RecordCategory[] {
  const out: RecordCategory[] = [];
  const seasons = groupBy(perfs, (p) => `${playerKey(p)}|${p.seasonYear}`);
  const careers = groupBy(perfs, playerKey);
  for (const scope of ['game', 'season', 'career'] as PlayerScope[]) {
    if (only && only.scope !== scope) continue;
    for (const stat of PLAYER_STATS) {
      if (stat.gameOnly && scope !== 'game') continue;
      if (only && only.key !== stat.key) continue;
      let entries: RecordEntry[];
      if (scope === 'game') {
        entries = ranked(perfs, stat.f, false, limit).map(({ row: p, rank, value }) => ({
          rank,
          value,
          name: p.name,
          playerId: p.playerId,
          position: p.position || null,
          team: p.team,
          teamIndex: p.teamIndex,
          seasonYear: p.seasonYear,
          seasonId: seasonIdByYear.get(p.seasonYear) ?? null,
          detail: `vs ${p.opponent} · ${p.result ?? ''} · ${when(p.week, p.bowlName)}`,
          current: p.seasonYear === currentYear,
        }));
      } else {
        const groups = scope === 'season' ? seasons : careers;
        const total = (a: Agg) => round1(a.games.reduce((n, g) => n + stat.f(g), 0));
        entries = ranked(groups, total, false, limit).map(({ row: a, rank, value }) => {
          const last = latest(a.games);
          const years = [...new Set(a.games.map((g) => g.seasonYear))].sort((x, y) => x - y);
          return {
            rank,
            value,
            name: last.name,
            playerId: last.playerId,
            position: last.position || null,
            team: teamsOf(a.games),
            teamIndex: last.teamIndex,
            seasonYear: last.seasonYear,
            seasonId: seasonIdByYear.get(last.seasonYear) ?? null,
            detail:
              scope === 'season'
                ? `${a.games.length} games`
                : `${years[0] === years[years.length - 1] ? years[0] : `${years[0]}–${years[years.length - 1]}`} · ${a.games.length} games`,
            current: last.seasonYear === currentYear,
          };
        });
      }
      out.push({ key: `${scope}:${stat.key}`, label: stat.label, scope, ascending: false, entries });
    }
  }
  return out;
}

function teamSeasonsOf(teamGames: TeamGame[]): TeamSeason[] {
  const map = new Map<string, TeamSeason>();
  for (const g of teamGames) {
    const k = `${g.seasonYear}|${g.team}`;
    const s = map.get(k) ?? { seasonYear: g.seasonYear, seasonId: g.seasonId, team: g.team, games: [] };
    s.games.push(g);
    map.set(k, s);
  }
  return [...map.values()];
}

const record = (s: TeamSeason) => {
  const w = wins(s);
  const l = s.games.filter((g) => g.pointsFor < g.pointsAgainst).length;
  return `${w}-${l}`;
};

function teamCategories(teamGames: TeamGame[], currentYear: number | null, limit: number, onlyKey?: string): RecordCategory[] {
  const out: RecordCategory[] = [];
  for (const stat of TEAM_GAME_STATS) {
    if (onlyKey && onlyKey !== stat.key) continue;
    const rows = teamGames.filter((g) => stat.qualifies?.(g) ?? true);
    out.push({
      key: `teamGame:${stat.key}`,
      label: stat.label,
      scope: 'teamGame',
      ascending: false,
      entries: ranked(rows, stat.f, false, limit).map(({ row: g, rank, value }) => ({
        rank,
        value,
        name: g.team,
        playerId: null,
        position: null,
        team: g.team,
        teamIndex: null,
        seasonYear: g.seasonYear,
        seasonId: g.seasonId,
        detail: `vs ${g.opponent} · ${g.pointsFor > g.pointsAgainst ? 'W' : g.pointsFor < g.pointsAgainst ? 'L' : 'T'} ${g.pointsFor}-${g.pointsAgainst} · ${when(g.week, g.bowlName)}`,
        current: g.seasonYear === currentYear,
      })),
    });
  }
  const seasons = teamSeasonsOf(teamGames);
  for (const stat of TEAM_SEASON_STATS) {
    if (onlyKey && onlyKey !== stat.key) continue;
    const rows = seasons.filter((s) => stat.qualifies?.(s) ?? true);
    out.push({
      key: `teamSeason:${stat.key}`,
      label: stat.label,
      scope: 'teamSeason',
      ascending: Boolean(stat.ascending),
      entries: ranked(rows, stat.f, Boolean(stat.ascending), limit).map(({ row: s, rank, value }) => ({
        rank,
        value,
        name: s.team,
        playerId: null,
        position: null,
        team: s.team,
        teamIndex: null,
        seasonYear: s.seasonYear,
        seasonId: s.seasonId,
        detail: `${record(s)} · ${s.games.length} games${s.seasonYear === currentYear ? ' (in progress)' : ''}`,
        current: s.seasonYear === currentYear,
      })),
    });
  }
  return out;
}

/* ─────────────────────────── records broken ─────────────────────────── */

/**
 * The week a running total first passed `mark` — the moment a season or
 * career record actually fell, so the internet reacts THAT week and not on
 * every sync after.
 */
function crossingWeek(games: { week: number; v: number }[], base: number, mark: number): number | null {
  let sum = base;
  for (const g of [...games].sort((a, b) => a.week - b.week)) {
    sum += g.v;
    if (sum > mark) return g.week;
  }
  return null;
}

function alertsFor(perfs: GamePerformance[], teamGames: TeamGame[], year: number, book: 'dynasty' | 'program'): RecordAlert[] {
  const prev = perfs.filter((p) => p.seasonYear < year);
  const cur = perfs.filter((p) => p.seasonYear === year);
  if (!prev.length || !cur.length) return []; // the first season sets every record — nothing is "broken"
  const alerts: RecordAlert[] = [];
  const push = (a: Omit<RecordAlert, 'book'>) => alerts.push({ ...a, book });
  // Grouped once, reused by every stat (an eight-season archive is ~300k lines).
  const prevGrouped = {
    season: groupBy(prev, (p) => `${playerKey(p)}|${p.seasonYear}`),
    career: groupBy(prev, playerKey),
  };
  const curGroups = groupBy(cur, playerKey);

  for (const stat of PLAYER_STATS) {
    // Single game.
    const prevBest = prev.reduce<GamePerformance | null>((b, p) => (stat.f(p) > (b ? stat.f(b) : 0) ? p : b), null);
    const curBest = cur.reduce<GamePerformance | null>((b, p) => (stat.f(p) > (b ? stat.f(b) : 0) ? p : b), null);
    if (prevBest && curBest && stat.f(curBest) > stat.f(prevBest)) {
      push({
        scope: 'game',
        categoryKey: `game:${stat.key}`,
        categoryLabel: stat.label,
        holder: curBest.name,
        position: curBest.position || null,
        team: curBest.team,
        value: stat.f(curBest),
        week: curBest.week,
        context: `vs ${curBest.opponent} [${curBest.result}]`,
        previous: { holder: prevBest.name, team: prevBest.team, value: stat.f(prevBest), seasonYear: prevBest.seasonYear },
      });
    }
    if (stat.gameOnly) continue;

    // Single season and career: running totals.
    for (const scope of ['season', 'career'] as const) {
      const totals = prevGrouped[scope].map((g) => ({ g, v: g.games.reduce((n, p) => n + stat.f(p), 0) }));
      const best = totals.reduce<(typeof totals)[number] | null>((b, t) => (t.v > (b?.v ?? 0) ? t : b), null);
      if (!best) continue;
      const priorCareer = new Map(scope === 'career' ? totals.map((t) => [t.g.key, t.v]) : []);
      let top: { alert: Omit<RecordAlert, 'book'>; total: number } | null = null;
      for (const g of curGroups) {
        // Extending your own record isn't breaking one.
        if (scope === 'career' && g.key === best.g.key) continue;
        const base = priorCareer.get(g.key) ?? 0;
        const total = base + g.games.reduce((n, p) => n + stat.f(p), 0);
        if (total <= best.v || (top && total <= top.total)) continue;
        const week = crossingWeek(g.games.map((p) => ({ week: p.week, v: stat.f(p) })), base, best.v);
        if (week === null) continue;
        const holderGame = latest(best.g.games);
        const last = latest(g.games);
        top = {
          total,
          alert: {
            scope,
            categoryKey: `${scope}:${stat.key}`,
            categoryLabel: stat.label,
            holder: last.name,
            position: last.position || null,
            team: teamsOf(g.games),
            value: round1(total),
            week,
            context: scope === 'season' ? `${g.games.length} games into ${year}` : `career total, still active`,
            previous: { holder: holderGame.name, team: teamsOf(best.g.games), value: round1(best.v), seasonYear: holderGame.seasonYear },
          },
        };
      }
      if (top) push(top.alert);
    }
  }

  // Team records.
  const prevGames = teamGames.filter((g) => g.seasonYear < year);
  const curGames = teamGames.filter((g) => g.seasonYear === year);
  for (const stat of TEAM_GAME_STATS.filter((s) => s.alert)) {
    const pb = prevGames.reduce<TeamGame | null>((b, g) => (stat.f(g) > (b ? stat.f(b) : 0) ? g : b), null);
    const cb = curGames.reduce<TeamGame | null>((b, g) => (stat.f(g) > (b ? stat.f(b) : 0) ? g : b), null);
    if (pb && cb && stat.f(cb) > stat.f(pb)) {
      push({
        scope: 'teamGame',
        categoryKey: `teamGame:${stat.key}`,
        categoryLabel: stat.label,
        holder: cb.team,
        position: null,
        team: cb.team,
        value: stat.f(cb),
        week: cb.week,
        context: `vs ${cb.opponent} (${cb.pointsFor}-${cb.pointsAgainst})`,
        previous: { holder: pb.team, team: pb.team, value: stat.f(pb), seasonYear: pb.seasonYear },
      });
    }
  }
  const prevSeasons = teamSeasonsOf(prevGames);
  for (const stat of TEAM_SEASON_STATS.filter((s) => s.alert)) {
    const pb = prevSeasons.reduce<TeamSeason | null>((b, s) => (stat.f(s) > (b ? stat.f(b) : 0) ? s : b), null);
    if (!pb) continue;
    let best: { s: TeamSeason; week: number; v: number } | null = null;
    for (const s of teamSeasonsOf(curGames)) {
      const v = stat.f(s);
      if (v <= stat.f(pb) || (best && v <= best.v)) continue;
      // Re-total week by week to find when it passed the old mark.
      const ordered = [...s.games].sort((a, b) => a.week - b.week);
      let week: number | null = null;
      for (let i = 1; i <= ordered.length && week === null; i++) {
        if (stat.f({ ...s, games: ordered.slice(0, i) }) > stat.f(pb)) week = ordered[i - 1].week;
      }
      if (week !== null) best = { s, week, v };
    }
    if (best) {
      push({
        scope: 'teamSeason',
        categoryKey: `teamSeason:${stat.key}`,
        categoryLabel: stat.label,
        holder: best.s.team,
        position: null,
        team: best.s.team,
        value: best.v,
        week: best.week,
        context: `${record(best.s)} so far in ${year}`,
        previous: { holder: pb.team, team: pb.team, value: stat.f(pb), seasonYear: pb.seasonYear },
      });
    }
  }
  return alerts;
}

/** Records set in `year`: the dynasty's book, then the program's (minus marks the dynasty list already has). */
function newRecordsFor(archive: Archive, year: number, userTeam: string | null): RecordAlert[] {
  const dynasty = alertsFor(archive.perfs, archive.teamGames, year, 'dynasty');
  if (!userTeam) return dynasty;
  const program = alertsFor(
    archive.perfs.filter((p) => p.team === userTeam),
    archive.teamGames.filter((g) => g.team === userTeam),
    year,
    'program',
  ).filter((a) => !dynasty.some((d) => d.categoryKey === a.categoryKey && d.holder === a.holder));
  return [...dynasty, ...program].sort((a, b) => b.week - a.week);
}

function userTeamOf(dynastyId: string): string | null {
  if (getDynastyById(dynastyId)?.neutralMode) return null;
  return getSeasonOverview(dynastyId)?.teamName || null;
}

/* ─────────────────────────────── public ─────────────────────────────── */

export function getRecordBook(dynastyId: string, team: string | null = null, limit = 10): RecordBookView {
  const archive = loadArchive(dynastyId);
  const currentSeasonYear = archive.years.length ? archive.years[archive.years.length - 1] : null;
  const userTeam = userTeamOf(dynastyId);
  const teams = [...new Set(archive.teamGames.map((g) => g.team))].sort((a, b) => a.localeCompare(b));
  const chosen = team && teams.includes(team) ? team : null;
  const perfs = chosen ? archive.perfs.filter((p) => p.team === chosen) : archive.perfs;
  const teamGames = chosen ? archive.teamGames.filter((g) => g.team === chosen) : archive.teamGames;
  return {
    seasons: archive.years,
    currentSeasonYear,
    userTeam,
    team: chosen,
    teams,
    categories: [
      ...playerCategories(perfs, currentSeasonYear, archive.seasonIdByYear, limit),
      ...teamCategories(teamGames, currentSeasonYear, limit),
    ],
    newRecords: currentSeasonYear === null ? [] : newRecordsFor(archive, currentSeasonYear, userTeam),
  };
}

/* ─────────────────────────── prompt blocks (the Net) ─────────────────────────── */

const SCOPE_WORD: Record<RecordScope, string> = {
  game: 'single-game',
  season: 'single-season',
  career: 'career',
  teamGame: 'team single-game',
  teamSeason: 'team single-season',
};

const fmt = (n: number) => (Number.isInteger(n) ? n.toLocaleString('en-US') : n.toFixed(1));

function alertLine(a: RecordAlert): string {
  const who = a.position ? `${a.holder} (${a.position}, ${a.team})` : a.holder;
  const book = a.book === 'dynasty' ? 'DYNASTY' : `${a.team} PROGRAM`;
  return `${book} ${SCOPE_WORD[a.scope]} ${a.categoryLabel.toLowerCase()} — ${who}: ${fmt(a.value)} (Wk ${a.week}, ${a.context}); old record ${fmt(a.previous.value)} by ${a.previous.holder}${a.previous.holder === a.previous.team ? '' : ` (${a.previous.team})`}, ${a.previous.seasonYear}`;
}

/**
 * Record watch for a weekly run: marks that fell this season, the ones from
 * the latest week flagged so the internet reacts the week it happens.
 */
export function recordAlertsText(dynastyId: string, seasonId: number, latestWeek: number): string {
  const archive = loadArchive(dynastyId);
  const year = [...archive.seasonIdByYear.entries()].find(([, id]) => id === seasonId)?.[0];
  if (year === undefined) return '';
  const alerts = newRecordsFor(archive, year, userTeamOf(dynastyId));
  if (!alerts.length) return '';
  const fresh = alerts.filter((a) => a.week >= latestWeek - 1);
  const older = alerts.filter((a) => a.week < latestWeek - 1);
  const since = archive.years[0];
  return `\n\nRECORD WATCH (COMPUTED from every box score since ${since} — these are DYNASTY-ERA records, not all-time NCAA records; say "dynasty record" / "program record since ${since}"):${
    fresh.length ? `\nJUST BROKEN (this week — react to these: at least one post or thread should be about the biggest one):\n${fresh.slice(0, 8).map(alertLine).join('\n')}` : ''
  }${older.length ? `\nBroken earlier this season (fair game to reference, not news anymore):\n${older.slice(0, 8).map(alertLine).join('\n')}` : ''}`;
}

/**
 * The record book as prompt text — top `perCategory` in each list. For the
 * Historian (always) and for conversations that ask about records.
 */
export function recordBookText(dynastyId: string, perCategory = 3, team: string | null = null): string {
  const view = getRecordBook(dynastyId, team, perCategory);
  if (!view.seasons.length) return '';
  const SECTION: Record<RecordScope, string> = {
    game: 'SINGLE GAME',
    season: 'SINGLE SEASON',
    career: 'CAREER (dynasty games only)',
    teamGame: 'TEAM — SINGLE GAME',
    teamSeason: 'TEAM — SINGLE SEASON',
  };
  const blocks = (Object.keys(SECTION) as RecordScope[]).map((scope) => {
    const lines = view.categories
      .filter((c) => c.scope === scope && c.entries.length)
      .map(
        (c) =>
          `${c.label}: ${c.entries
            .map((e) => `${e.rank}. ${e.playerId !== null ? `${e.name} (${e.position}, ${e.team})` : e.name} ${fmt(e.value)}${scope === 'career' ? '' : ` ${e.seasonYear}`} — ${e.detail}`)
            .join('; ')}`,
      );
    return lines.length ? `${SECTION[scope]}\n${lines.join('\n')}` : '';
  });
  const range = `${view.seasons[0]}–${view.seasons[view.seasons.length - 1]}`;
  const title = team ? `${team.toUpperCase()} PROGRAM RECORD BOOK` : 'DYNASTY RECORD BOOK';
  return `\n\n${title} (COMPUTED over EVERY box score ${range} — complete for the dynasty era; NOT the all-time NCAA book):\n${blocks.filter(Boolean).join('\n\n')}`;
}

/** Does this text ask about records / all-time bests? */
export function asksAboutRecords(text: string): boolean {
  return /\brecords?\b|all[- ]time|\bever\b|in (dynasty|program|school) history|\bmost .{0,40} (in a|single|season|career|game)|\bhighest\b|\bbest (single|season|game|career)/i.test(text);
}

/* ─────────────────────────── one leaderboard, any cut ─────────────────────────── */

/** Every stat key a leaderboard can rank, for tool schemas and validation. */
export const LEADERBOARD_STATS = {
  player: PLAYER_STATS.map((s) => s.key),
  team: [...TEAM_GAME_STATS.map((s) => s.key), ...TEAM_SEASON_STATS.map((s) => s.key)],
};

export type LeaderboardScope = 'game' | 'season' | 'career' | 'teamGame' | 'teamSeason';

/**
 * One ranked list cut any way — a stat, a scope, optionally one season and/or
 * one program, up to 50 deep. The Historian's "who led the nation in sacks in
 * 2031?" or "UTSA's top 25 career rushers", answered from every box score
 * instead of a top-five table.
 */
export function statLeaders(
  dynastyId: string,
  opts: { stat: string; scope: LeaderboardScope; year?: number | null; team?: string | null; limit?: number },
): RecordCategory | null {
  const archive = loadArchive(dynastyId);
  const limit = Math.max(1, Math.min(50, Math.round(opts.limit ?? 15)));
  const year = opts.year ?? null;
  const team = opts.team ?? null;
  const currentYear = archive.years.length ? archive.years[archive.years.length - 1] : null;
  const perfs = archive.perfs.filter((p) => (year === null || p.seasonYear === year) && (team === null || p.team === team));
  const teamGames = archive.teamGames.filter((g) => (year === null || g.seasonYear === year) && (team === null || g.team === team));
  const cats =
    opts.scope === 'teamGame' || opts.scope === 'teamSeason'
      ? teamCategories(teamGames, currentYear, limit, opts.stat).filter((c) => c.scope === opts.scope)
      : playerCategories(perfs, currentYear, archive.seasonIdByYear, limit, { scope: opts.scope, key: opts.stat });
  return cats[0] ?? null;
}

/** Years with box scores, and the team names that appear in them (for validating tool input). */
export function archiveIndex(dynastyId: string): { years: number[]; teams: string[] } {
  const archive = loadArchive(dynastyId);
  return { years: archive.years, teams: [...new Set(archive.teamGames.map((g) => g.team))].sort((a, b) => a.localeCompare(b)) };
}
