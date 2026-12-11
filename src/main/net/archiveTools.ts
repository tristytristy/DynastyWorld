import type Anthropic from '@anthropic-ai/sdk';
import { getSeasonsByDynasty, getSnapshot } from '../../database/helpers';
import { getLeagueScores } from '../../database/getLeagueScores';
import { archiveIndex, LEADERBOARD_STATS, statLeaders, type LeaderboardScope } from '../../database/getRecordBook';
import { dynastyPerformances, playerGameLogsText, statLine, type GamePerformance } from './playerGames';
import { teamHistoryText } from './dynastyMemory';
import type { CoachData } from '../../extractors/extract-coaches';
import type { TeamData } from '../../extractors/extract-teams';
import type { YearSummaryData } from '../../extractors/extract-league-history';

/**
 * THE HISTORIAN'S RESEARCH DESK (user report, 2026-12-10): asked about
 * coaches and careers, the Historian wrote "head coaches are recorded only
 * for national champions" and "the archive keeps full-season totals only for
 * top-five players". Both were false: every synced season stores the whole
 * league's coaching staffs and every player's box score in every game. The
 * Historian was simply handed a summary, because the whole archive can't
 * fit in one prompt.
 *
 * So it gets tools instead, and looks things up the way a researcher would:
 * search a name, pull a career, rank any stat any way, open any team-season.
 * Every tool reads snapshots the sync already wrote; nothing new is stored.
 */

const MAX_RESULT_CHARS = 14_000;

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9& ]/g, ' ').replace(/\s+/g, ' ').trim();
const matches = (name: string, query: string) => {
  const hay = ` ${norm(name)} `;
  const words = norm(query).split(' ').filter(Boolean);
  return words.length > 0 && words.every((w) => hay.includes(` ${w}`));
};

function clip(text: string): string {
  return text.length <= MAX_RESULT_CHARS ? text : `${text.slice(0, MAX_RESULT_CHARS)}\n…(cut for length — narrow the request, e.g. add a team or year)`;
}

/* ─────────────────────────── coaches across seasons ─────────────────────────── */

interface CoachSighting {
  key: string;
  name: string;
  seasonYear: number;
  seasonId: number;
  team: string;
  role: string;
  age: number;
  yearsCoaching: number;
  seasonsWithTeam: number;
}

const ROLE: Record<string, string> = {
  HeadCoach: 'head coach',
  OffensiveCoordinator: 'offensive coordinator',
  DefensiveCoordinator: 'defensive coordinator',
};

/**
 * Every coach in every synced season. Identity is first + last name + the
 * save's PresentationId together — none is unique alone (see
 * getCoachingTree.ts for the measured collisions).
 */
function coachSightings(dynastyId: string): CoachSighting[] {
  const out: CoachSighting[] = [];
  for (const season of getSeasonsByDynasty(dynastyId).filter((s) => s.hasFullData)) {
    const coaches = getSnapshot<CoachData[]>(season.id, 'coaches') ?? [];
    const teams = new Map((getSnapshot<TeamData[]>(season.id, 'teams') ?? []).map((t) => [t.teamIndex, t.displayName]));
    for (const c of coaches) {
      if (!c.lastName) continue;
      const team = teams.get(c.teamIndex);
      if (!team) continue; // unemployed / no school this season
      out.push({
        key: [c.firstName, c.lastName, c.presentationId].join('\u0000'),
        name: `${c.firstName} ${c.lastName}`.trim(),
        seasonYear: season.seasonYear,
        seasonId: season.id,
        team,
        role: ROLE[c.position] ?? c.position,
        age: c.age,
        yearsCoaching: c.yearsCoaching,
        seasonsWithTeam: c.seasonsWithTeam,
      });
    }
  }
  return out.sort((a, b) => a.seasonYear - b.seasonYear);
}

/** A team's season from its played games: record, points, and postseason results. */
function teamSeasonFromScores(dynastyId: string, seasonId: number, team: string) {
  const games = (getLeagueScores(dynastyId, seasonId)?.games ?? [])
    .filter((g) => g.homeScore !== null && g.awayScore !== null && (g.homeTeamName === team || g.awayTeamName === team))
    .sort((a, b) => a.week - b.week);
  let w = 0;
  let l = 0;
  const lines: string[] = [];
  const post: string[] = [];
  for (const g of games) {
    const home = g.homeTeamName === team;
    const us = (home ? g.homeScore : g.awayScore)!;
    const them = (home ? g.awayScore : g.homeScore)!;
    const result = us > them ? 'W' : us < them ? 'L' : 'T';
    if (result === 'W') w++;
    else if (result === 'L') l++;
    const opp = home ? g.awayTeamName : g.homeTeamName;
    const oppRank = home ? g.awayRank : g.homeRank;
    const tag = g.isNationalChampionship ? 'National Championship' : g.bowlName;
    lines.push(`Wk ${g.week}${tag ? ` (${tag})` : ''}: ${home ? 'vs' : 'at'} ${oppRank ? `#${oppRank} ` : ''}${opp} — ${result} ${us}-${them}`);
    if (tag) post.push(`${tag} ${result} ${us}-${them} vs ${opp}`);
  }
  return { wins: w, losses: l, lines, post };
}

/* ─────────────────────────────── the tools ─────────────────────────────── */

type ToolInput = Record<string, unknown>;

const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);
const int = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : null);

class ToolInputError extends Error {}

function need(input: ToolInput, field: string): string {
  const v = str(input[field]);
  if (!v) throw new ToolInputError(`"${field}" is required.`);
  return v;
}

function resolveTeam(dynastyId: string, raw: string | null): string | null {
  if (!raw) return null;
  const { teams } = archiveIndex(dynastyId);
  const exact = teams.find((t) => norm(t) === norm(raw));
  if (exact) return exact;
  const partial = teams.filter((t) => matches(t, raw));
  if (partial.length === 1) return partial[0];
  throw new ToolInputError(
    partial.length ? `"${raw}" matches several teams: ${partial.slice(0, 10).join(', ')}. Use the exact name.` : `No team named "${raw}" in the archive.`,
  );
}

function searchArchive(dynastyId: string, input: ToolInput): string {
  const query = need(input, 'query');
  const perfs = dynastyPerformances(dynastyId);
  const players = new Map<string, { name: string; positions: Set<string>; teams: Set<string>; years: Set<number>; games: number }>();
  for (const p of perfs) {
    if (!matches(p.name, query)) continue;
    const k = `${p.playerId}|${p.name}`;
    const e = players.get(k) ?? { name: p.name, positions: new Set(), teams: new Set(), years: new Set(), games: 0 };
    if (p.position) e.positions.add(p.position);
    e.teams.add(p.team);
    e.years.add(p.seasonYear);
    e.games++;
    players.set(k, e);
  }
  const coaches = new Map<string, CoachSighting[]>();
  for (const c of coachSightings(dynastyId)) {
    if (!matches(c.name, query)) continue;
    coaches.set(c.key, [...(coaches.get(c.key) ?? []), c]);
  }
  const { teams } = archiveIndex(dynastyId);
  const teamHits = teams.filter((t) => matches(t, query));
  const span = (ys: Iterable<number>) => {
    const a = [...ys].sort((x, y) => x - y);
    return a[0] === a[a.length - 1] ? `${a[0]}` : `${a[0]}–${a[a.length - 1]}`;
  };
  const out: string[] = [];
  if (players.size) {
    out.push(
      `PLAYERS (${players.size}):\n${[...players.values()]
        .sort((a, b) => b.games - a.games)
        .slice(0, 25)
        .map((p) => `${p.name} — ${[...p.positions].join('/')}, ${[...p.teams].join(' / ')}, ${span(p.years)}, ${p.games} games logged`)
        .join('\n')}`,
    );
  }
  if (coaches.size) {
    out.push(
      `COACHES (${coaches.size}):\n${[...coaches.values()]
        .slice(0, 15)
        .map((s) => `${s[0].name} — ${[...new Set(s.map((x) => `${x.role} at ${x.team}`))].join(', then ')} (${span(s.map((x) => x.seasonYear))})`)
        .join('\n')}`,
    );
  }
  if (teamHits.length) out.push(`TEAMS: ${teamHits.slice(0, 20).join(', ')}`);
  return out.length ? out.join('\n\n') : `Nothing in the archive matches "${query}". Try a last name only, or check the spelling.`;
}

function playerCareer(dynastyId: string, input: ToolInput): string {
  const name = need(input, 'name');
  const team = resolveTeam(dynastyId, str(input.team));
  const perfs = dynastyPerformances(dynastyId).filter((p) => matches(p.name, name) && (!team || p.team === team));
  if (!perfs.length) return `No games logged for "${name}"${team ? ` at ${team}` : ''}. Use search_archive to find the exact name.`;
  const people = [...new Set(perfs.map((p) => `${p.playerId}|${p.name}`))];
  if (people.length > 1 && !team) {
    const exact = perfs.filter((p) => norm(p.name) === norm(name));
    const exactPeople = [...new Set(exact.map((p) => `${p.playerId}|${p.name}`))];
    if (exactPeople.length !== 1) {
      const list = people.slice(0, 12).map((k) => {
        const g = perfs.filter((p) => `${p.playerId}|${p.name}` === k);
        return `${g[0].name} (${g[0].position}, ${[...new Set(g.map((x) => x.team))].join('/')}, ${Math.min(...g.map((x) => x.seasonYear))}–${Math.max(...g.map((x) => x.seasonYear))})`;
      });
      return `Several players match "${name}" — call again with the exact name and team:\n${list.join('\n')}`;
    }
  }
  const key = people.length === 1 ? people[0] : `${perfs.find((p) => norm(p.name) === norm(name))!.playerId}|${perfs.find((p) => norm(p.name) === norm(name))!.name}`;
  const mine = perfs.filter((p) => `${p.playerId}|${p.name}` === key);
  const fullName = mine[0].name;
  // Awards from every season's league summary.
  const awards: string[] = [];
  for (const season of getSeasonsByDynasty(dynastyId)) {
    const summary = getSnapshot<YearSummaryData>(season.id, 'yearSummary');
    for (const a of summary?.awards ?? []) {
      if (norm(`${a.firstName} ${a.lastName}`) === norm(fullName)) awards.push(`${season.seasonYear} ${a.awardType} (${a.teamDisplayName})`);
    }
  }
  const log = playerGameLogsText([fullName], mine, 'CAREER (every logged game, with season totals):');
  return `${log.trim()}${awards.length ? `\n\nAWARDS: ${awards.join('; ')}` : '\n\nAWARDS: none recorded in the league award history.'}`;
}

const SCOPES: LeaderboardScope[] = ['game', 'season', 'career', 'teamGame', 'teamSeason'];

function statLeadersTool(dynastyId: string, input: ToolInput): string {
  const stat = need(input, 'stat');
  const scope = need(input, 'scope') as LeaderboardScope;
  if (!SCOPES.includes(scope)) throw new ToolInputError(`"scope" must be one of ${SCOPES.join(', ')}.`);
  const isTeam = scope === 'teamGame' || scope === 'teamSeason';
  const valid = isTeam ? LEADERBOARD_STATS.team : LEADERBOARD_STATS.player;
  if (!valid.includes(stat)) throw new ToolInputError(`"stat" for scope ${scope} must be one of: ${valid.join(', ')}.`);
  const year = int(input.year);
  const { years } = archiveIndex(dynastyId);
  if (year !== null && !years.includes(year)) return `No box scores for ${year}. Seasons with box scores: ${years.join(', ')}.`;
  const team = resolveTeam(dynastyId, str(input.team));
  const board = statLeaders(dynastyId, { stat, scope, year, team, limit: int(input.limit) ?? 15 });
  if (!board || !board.entries.length) return 'Nobody qualifies for that list.';
  const cut = [year ? `${year} only` : `all seasons ${years[0]}–${years[years.length - 1]}`, team ? `${team} only` : 'whole league'].join(', ');
  const rows = board.entries.map(
    (e) =>
      `${e.rank}. ${e.playerId !== null ? `${e.name} (${e.position}, ${e.team})` : e.name} — ${Number.isInteger(e.value) ? e.value : e.value.toFixed(1)}${
        scope === 'career' ? '' : ` — ${e.seasonYear}`
      } — ${e.detail}`,
  );
  return `${board.label.toUpperCase()} — ${scope} leaders (${cut}; computed from every box score):\n${rows.join('\n')}`;
}

function coachCareer(dynastyId: string, input: ToolInput): string {
  const name = need(input, 'name');
  const sightings = coachSightings(dynastyId).filter((c) => matches(c.name, name));
  if (!sightings.length) return `No coach named "${name}" on any staff in the synced seasons. Use search_archive to check the spelling.`;
  const people = [...new Set(sightings.map((s) => s.key))];
  if (people.length > 1) {
    const exact = [...new Set(sightings.filter((s) => norm(s.name) === norm(name)).map((s) => s.key))];
    if (exact.length !== 1) {
      return `Several coaches match "${name}":\n${people
        .slice(0, 10)
        .map((k) => {
          const s = sightings.filter((x) => x.key === k);
          return `${s[0].name} — ${[...new Set(s.map((x) => `${x.role} at ${x.team}`))].join(', then ')}`;
        })
        .join('\n')}\nCall again with the full name.`;
    }
    people.splice(0, people.length, exact[0]);
  }
  const mine = sightings.filter((s) => s.key === people[0]);
  const titles = new Map<number, YearSummaryData | null>();
  let hcW = 0;
  let hcL = 0;
  const rows = mine.map((s) => {
    let line = `${s.seasonYear}: ${s.role} at ${s.team} (age ${s.age}, ${s.yearsCoaching} yrs coaching, season ${s.seasonsWithTeam} there)`;
    if (s.role === 'head coach') {
      const t = teamSeasonFromScores(dynastyId, s.seasonId, s.team);
      hcW += t.wins;
      hcL += t.losses;
      if (!titles.has(s.seasonYear)) titles.set(s.seasonYear, getSnapshot<YearSummaryData>(s.seasonId, 'yearSummary') ?? null);
      const summary = titles.get(s.seasonYear);
      const natl = summary?.nationalChampion?.teamName === s.team ? ' — NATIONAL CHAMPIONS' : '';
      const conf = summary?.conferenceChampions?.find((c) => c.winningTeamName === s.team);
      line += ` — team went ${t.wins}-${t.losses}${conf ? `, won the ${conf.conferenceName} title` : ''}${natl}${t.post.length ? `; postseason: ${t.post.join('; ')}` : ''}`;
    }
    return line;
  });
  const hcYears = mine.filter((s) => s.role === 'head coach').length;
  return `${mine[0].name} — every synced season he appears on a staff (as of that season's last sync):\n${rows.join('\n')}${
    hcYears ? `\n\nAS HEAD COACH in these seasons: ${hcYears} seasons, ${hcW}-${hcL} (${((hcW / Math.max(1, hcW + hcL)) * 100).toFixed(1)}%)` : ''
  }\nNOTE: seasons that were never synced (history-only years) carry no staff data.`;
}

function teamHistoryTool(dynastyId: string, input: ToolInput): string {
  const team = resolveTeam(dynastyId, need(input, 'team'));
  if (!team) throw new ToolInputError('"team" is required.');
  const years = new Set(getSeasonsByDynasty(dynastyId).map((s) => s.seasonYear));
  const history = teamHistoryText(dynastyId, team, years) || `${team}: no program history snapshot.`;
  // Head coach each synced season, from the staff snapshots.
  const hcs = coachSightings(dynastyId)
    .filter((c) => c.team === team && c.role === 'head coach')
    .map((c) => `${c.seasonYear}: ${c.name}`);
  return `${history}${hcs.length ? `\n\nHEAD COACH BY SEASON (staff snapshots):\n${hcs.join('\n')}` : ''}`;
}

function teamSeasonTool(dynastyId: string, input: ToolInput): string {
  const team = resolveTeam(dynastyId, need(input, 'team'));
  const year = int(input.year);
  if (!team || year === null) throw new ToolInputError('"team" and "year" are required.');
  const season = getSeasonsByDynasty(dynastyId).find((s) => s.seasonYear === year);
  if (!season) return `No season ${year} in the archive.`;
  const t = teamSeasonFromScores(dynastyId, season.id, team);
  const staff = coachSightings(dynastyId)
    .filter((c) => c.seasonYear === year && c.team === team)
    .map((c) => `${c.role}: ${c.name}`);
  const perfs: GamePerformance[] = dynastyPerformances(dynastyId).filter((p) => p.seasonYear === year && p.team === team);
  const byPlayer = new Map<string, GamePerformance[]>();
  for (const p of perfs) byPlayer.set(`${p.playerId}|${p.name}`, [...(byPlayer.get(`${p.playerId}|${p.name}`) ?? []), p]);
  const sumOf = (games: GamePerformance[], f: (p: GamePerformance) => number) => games.reduce((n, g) => n + f(g), 0);
  const leaders = (label: string, f: (p: GamePerformance) => number, n = 3) =>
    `${label}: ${[...byPlayer.values()]
      .map((g) => ({ g, v: sumOf(g, f) }))
      .filter((x) => x.v > 0)
      .sort((a, b) => b.v - a.v)
      .slice(0, n)
      .map((x) => `${x.g[0].name} (${x.g[0].position}) ${Number.isInteger(x.v) ? x.v : x.v.toFixed(1)}`)
      .join('; ') || '—'}`;
  const best = [...perfs].sort((a, b) => b.impact - a.impact).slice(0, 5).map((p) => `Wk ${p.week} ${p.name} vs ${p.opponent}: ${statLine(p)}`);
  return [
    `${team} ${year}: ${t.wins}-${t.losses}`,
    staff.length ? `STAFF: ${staff.join('; ')}` : 'STAFF: not captured this season',
    `RESULTS:\n${t.lines.join('\n') || 'no played games'}`,
    perfs.length
      ? `SEASON LEADERS (summed box scores):\n${[
          leaders('Passing yds', (p) => p.offense?.passYards ?? 0),
          leaders('Passing TD', (p) => p.offense?.passTDs ?? 0),
          leaders('Rushing yds', (p) => p.offense?.rushYards ?? 0),
          leaders('Rushing TD', (p) => p.offense?.rushTDs ?? 0),
          leaders('Receiving yds', (p) => p.offense?.receivingYards ?? 0),
          leaders('Receiving TD', (p) => p.offense?.receivingTDs ?? 0),
          leaders('Tackles', (p) => (p.defense ? p.defense.tackles + p.defense.assistedTackles : 0)),
          leaders('Sacks', (p) => p.defense?.sacks ?? 0),
          leaders('Interceptions', (p) => p.defense?.interceptions ?? 0),
        ].join('\n')}\nBEST GAMES:\n${best.join('\n')}`
      : 'No box scores this season.',
  ].join('\n\n');
}

function seasonOverviewTool(dynastyId: string, input: ToolInput): string {
  const year = int(input.year);
  if (year === null) throw new ToolInputError('"year" is required.');
  const season = getSeasonsByDynasty(dynastyId).find((s) => s.seasonYear === year);
  if (!season) return `No season ${year} in the archive.`;
  const summary = getSnapshot<YearSummaryData>(season.id, 'yearSummary');
  const post = (getLeagueScores(dynastyId, season.id)?.games ?? [])
    .filter((g) => g.homeScore !== null && g.awayScore !== null && (g.isBowlGame || g.isNationalChampionship || g.bowlName))
    .map((g) => {
      const homeWon = (g.homeScore ?? 0) > (g.awayScore ?? 0);
      const [w, l, ws, ls] = homeWon ? [g.homeTeamName, g.awayTeamName, g.homeScore, g.awayScore] : [g.awayTeamName, g.homeTeamName, g.awayScore, g.homeScore];
      return `${g.isNationalChampionship ? 'National Championship' : g.bowlName}: ${w} def. ${l} ${ws}-${ls}`;
    });
  const c = summary?.nationalChampion;
  return [
    `${year}${season.hasFullData ? '' : ' (history-only season: champions and awards, no box scores)'}`,
    c ? `NATIONAL CHAMPION: ${c.teamName} (${c.wins}-${c.losses})${c.coachLastName ? `, HC ${c.coachFirstName} ${c.coachLastName}` : ''}${summary?.runnerUp ? `, def. ${summary.runnerUp.teamName} ${c.score}-${summary.runnerUp.score}` : ''}` : 'No champion recorded yet.',
    summary?.conferenceChampions?.length ? `CONFERENCE CHAMPIONS: ${summary.conferenceChampions.map((x) => `${x.conferenceName}: ${x.winningTeamName}`).join('; ')}` : '',
    summary?.awards?.length ? `AWARDS:\n${summary.awards.map((a) => `${a.awardType}: ${a.firstName} ${a.lastName} (${a.position}, ${a.teamDisplayName})`).join('\n')}` : '',
    post.length ? `BOWLS AND PLAYOFF:\n${post.join('\n')}` : '',
  ]
    .filter(Boolean)
    .join('\n\n');
}

/* ─────────────────────────── definitions + dispatch ─────────────────────────── */

const yearProp = { type: 'integer', description: 'Season year, e.g. 2031.' };
const teamProp = { type: 'string', description: 'School name as the archive spells it, e.g. "Texas State".' };

export const ARCHIVE_TOOLS: Anthropic.Beta.Messages.BetaTool[] = [
  {
    name: 'search_archive',
    description: 'Find players, coaches and teams whose names match a query (full or partial name). Use it first when unsure of a spelling or of who someone is.',
    input_schema: { type: 'object', properties: { query: { type: 'string', description: 'A name or part of one.' } }, required: ['query'] },
  },
  {
    name: 'player_career',
    description: "A player's complete dynasty career: season-by-season totals, every logged game with opponent and score, and league awards. Works for ANY player, not only national leaders.",
    input_schema: {
      type: 'object',
      properties: { name: { type: 'string', description: 'Player name.' }, team: { ...teamProp, description: 'Optional — to tell apart two players with the same name.' } },
      required: ['name'],
    },
  },
  {
    name: 'stat_leaders',
    description: `Rank any stat, computed from every box score: scope "game" (best single games), "season" (season totals), "career" (dynasty careers), "teamGame" or "teamSeason". Optionally cut to one year and/or one team, up to 50 deep. Player stats: ${LEADERBOARD_STATS.player.join(', ')}. Team stats: ${LEADERBOARD_STATS.team.join(', ')}.`,
    input_schema: {
      type: 'object',
      properties: {
        stat: { type: 'string' },
        scope: { type: 'string', enum: SCOPES },
        year: { ...yearProp, description: 'Optional — one season only.' },
        team: { ...teamProp, description: 'Optional — one program only.' },
        limit: { type: 'integer', description: 'How many to return (1-50, default 15).' },
      },
      required: ['stat', 'scope'],
    },
  },
  {
    name: 'coach_career',
    description: "A coach's path through every synced season: school, role (head coach / coordinator), age, and, for head-coaching seasons, the team's record, conference titles, national titles and postseason results. Works for every coach on every staff, not only champions.",
    input_schema: { type: 'object', properties: { name: { type: 'string', description: 'Coach name.' } }, required: ['name'] },
  },
  {
    name: 'team_history',
    description: "A program's dynasty years: record, conference record, final rank, conference titles, playoff finish, and its head coach each season.",
    input_schema: { type: 'object', properties: { team: teamProp }, required: ['team'] },
  },
  {
    name: 'team_season',
    description: "One team's season: every game with score, its coaching staff, its season stat leaders and its best individual games.",
    input_schema: { type: 'object', properties: { team: teamProp, year: yearProp }, required: ['team', 'year'] },
  },
  {
    name: 'season_overview',
    description: "One season league-wide: national champion and title game, conference champions, every award winner, and every bowl and playoff result.",
    input_schema: { type: 'object', properties: { year: yearProp }, required: ['year'] },
  },
].map((t) => ({ ...t, eager_input_streaming: true }) as Anthropic.Beta.Messages.BetaTool);

const HANDLERS: Record<string, (dynastyId: string, input: ToolInput) => string> = {
  search_archive: searchArchive,
  player_career: playerCareer,
  stat_leaders: statLeadersTool,
  coach_career: coachCareer,
  team_history: teamHistoryTool,
  team_season: teamSeasonTool,
  season_overview: seasonOverviewTool,
};

/** Runs one tool call. Bad input comes back as an error result the model can correct, never a throw. */
export function runArchiveTool(dynastyId: string, name: string, input: unknown): { content: string; isError: boolean } {
  const handler = HANDLERS[name];
  if (!handler) return { content: `Unknown tool "${name}".`, isError: true };
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { content: 'Tool input must be a JSON object.', isError: true };
  try {
    return { content: clip(handler(dynastyId, input as ToolInput)), isError: false };
  } catch (err) {
    if (err instanceof ToolInputError) return { content: err.message, isError: true };
    return { content: `Lookup failed: ${err instanceof Error ? err.message : String(err)}`, isError: true };
  }
}
