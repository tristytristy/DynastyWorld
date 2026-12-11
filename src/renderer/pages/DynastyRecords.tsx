import { useEffect, useMemo, useState } from 'react';
import { SurfaceCard } from '../components/ui/SurfaceCard';
import { TeamLogo } from '../components/common/TeamLogo';
import { Select, type SelectOption } from '../components/ui/Select';
import { usePlayerModal } from '../data/PlayerModalProvider';
import type { RecordAlert, RecordBookView, RecordCategory, RecordEntry, RecordScope } from '../../shared/types';

/**
 * Dynasty records — the record book computed from every box score in the
 * archive (src/database/getRecordBook.ts). Top 10 per stat, cut to the whole
 * league or one program, with this season's broken marks up top.
 */

type Tab = 'game' | 'season' | 'career' | 'team';

const TABS: { value: Tab; label: string }[] = [
  { value: 'game', label: 'Single game' },
  { value: 'season', label: 'Single season' },
  { value: 'career', label: 'Career' },
  { value: 'team', label: 'Team' },
];

const SCOPE_LABEL: Record<RecordScope, string> = {
  game: 'single game',
  season: 'single season',
  career: 'career',
  teamGame: 'team, single game',
  teamSeason: 'team, single season',
};

const TEAM_FILTER_KEY = 'cfb.recordBookTeam';

function readStored(key: string): string {
  try {
    return window.localStorage.getItem(key) ?? '';
  } catch {
    return '';
  }
}

function writeStored(key: string, value: string) {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    /* private window / blocked storage — the filter just won't be remembered */
  }
}

const fmt = (n: number) => (Number.isInteger(n) ? n.toLocaleString() : n.toFixed(1));

function EntryRow({ entry, dynastyId, scope, showNew }: { entry: RecordEntry; dynastyId: string; scope: RecordScope; showNew: boolean }) {
  const { openPlayerModal } = usePlayerModal();
  const isTeamBoard = scope === 'teamGame' || scope === 'teamSeason';
  const canOpen = entry.playerId !== null && entry.seasonId !== null;
  const name = canOpen ? (
    <button
      type="button"
      className="truncate text-left font-semibold text-slate-900 hover:underline dark:text-white"
      onClick={() =>
        openPlayerModal(
          dynastyId,
          entry.playerId!,
          entry.seasonId!,
          undefined,
          { name: entry.name, position: entry.position ?? '', teamDisplayName: entry.team },
          entry.teamIndex ?? undefined,
        )
      }
    >
      {entry.name}
    </button>
  ) : (
    <span className="truncate font-semibold text-slate-900 dark:text-white">{entry.name}</span>
  );
  const logoTeam = entry.team.split(' / ').pop() ?? entry.team;
  return (
    <li className="flex items-center gap-2.5 border-t border-slate-100 py-2 first:border-t-0 dark:border-slate-800/60">
      <span className="w-5 shrink-0 text-right text-xs font-semibold text-slate-400 dark:text-slate-500">{entry.rank}</span>
      <TeamLogo team={{ assetName: logoTeam, label: logoTeam }} size="sm" className="!h-5 !w-5 shrink-0" />
      <div className="min-w-0 flex-1">
        <p className="flex min-w-0 items-center gap-1.5 text-sm">
          {name}
          {entry.current && showNew && (
            <span
              className="shrink-0 rounded bg-amber-100 px-1.5 py-px text-[10px] font-bold uppercase tracking-wide text-amber-800 dark:bg-amber-400/15 dark:text-amber-300"
              title={scope === 'career' ? 'Played in the newest season' : 'Set in the newest season'}
            >
              {scope === 'career' ? 'Active' : 'New'}
            </span>
          )}
        </p>
        <p className="truncate text-xs text-slate-500 dark:text-slate-400" title={entry.detail}>
          {isTeamBoard ? '' : `${entry.position ?? ''} · ${entry.team} · `}
          {scope === 'career' ? '' : `${entry.seasonYear} · `}
          {entry.detail}
        </p>
      </div>
      <span className="shrink-0 proportional-nums text-base font-semibold tracking-tight text-slate-950 dark:text-white">{fmt(entry.value)}</span>
    </li>
  );
}

function CategoryCard({ category, dynastyId, showNew }: { category: RecordCategory; dynastyId: string; showNew: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const shown = expanded ? category.entries : category.entries.slice(0, 5);
  return (
    <SurfaceCard className="flex flex-col">
      <h4 className="text-sm font-semibold tracking-tight text-slate-950 dark:text-white">{category.label}</h4>
      {category.entries.length === 0 ? (
        <p className="mt-3 text-xs text-slate-400 dark:text-slate-500">Nobody on the board yet.</p>
      ) : (
        <ul className="mt-2">
          {shown.map((e, i) => (
            <EntryRow key={`${e.name}-${e.seasonYear}-${e.detail}-${i}`} entry={e} dynastyId={dynastyId} scope={category.scope} showNew={showNew} />
          ))}
        </ul>
      )}
      {category.entries.length > 5 && (
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="mt-auto pt-2 text-left text-xs font-semibold text-slate-400 hover:text-slate-700 dark:text-slate-500 dark:hover:text-slate-200"
        >
          {expanded ? 'Show top 5' : `Show top ${category.entries.length}`}
        </button>
      )}
    </SurfaceCard>
  );
}

function AlertRow({ alert }: { alert: RecordAlert }) {
  const who = alert.position ? `${alert.holder} (${alert.position}, ${alert.team})` : alert.holder;
  return (
    <li className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 border-t border-slate-100 py-2 text-sm first:border-t-0 dark:border-slate-800/60">
      <span
        className={`rounded px-1.5 py-px text-[10px] font-bold uppercase tracking-wide ${
          alert.book === 'dynasty'
            ? 'bg-amber-100 text-amber-800 dark:bg-amber-400/15 dark:text-amber-300'
            : 'bg-sky-100 text-sky-800 dark:bg-sky-400/15 dark:text-sky-300'
        }`}
      >
        {alert.book === 'dynasty' ? 'Dynasty' : 'Program'}
      </span>
      <span className="font-semibold text-slate-900 dark:text-white">{who}</span>
      <span className="text-slate-600 dark:text-slate-300">
        {fmt(alert.value)} {alert.categoryLabel.toLowerCase()} ({SCOPE_LABEL[alert.scope]})
      </span>
      <span className="text-xs text-slate-400 dark:text-slate-500">
        Wk {alert.week} · broke {alert.previous.holder}&apos;s {fmt(alert.previous.value)} from {alert.previous.seasonYear}
      </span>
    </li>
  );
}

export function DynastyRecords({ dynastyId }: { dynastyId: string }) {
  const [team, setTeam] = useState<string>(() => readStored(TEAM_FILTER_KEY));
  const [tab, setTab] = useState<Tab>('game');
  const [view, setView] = useState<RecordBookView | undefined>(undefined);

  useEffect(() => {
    let cancelled = false;
    setView(undefined);
    window.api.db.getRecordBook(dynastyId, team || null).then((v) => !cancelled && setView(v));
    return () => {
      cancelled = true;
    };
  }, [dynastyId, team]);

  const teamOptions = useMemo<SelectOption<string>[]>(() => {
    if (!view) return [{ value: '', label: 'Whole league' }];
    const logo = (t: string) => <TeamLogo team={{ assetName: t, label: t }} size="sm" className="!h-4 !w-4" />;
    return [
      { value: '', label: 'Whole league' },
      ...(view.userTeam ? [{ value: view.userTeam, label: view.userTeam, meta: 'your program', icon: logo(view.userTeam) }] : []),
      ...view.teams.filter((t) => t !== view.userTeam).map((t) => ({ value: t, label: t, icon: logo(t) })),
    ];
  }, [view]);

  function chooseTeam(value: string) {
    setTeam(value);
    writeStored(TEAM_FILTER_KEY, value);
  }

  if (view === undefined) return <p className="text-slate-500 dark:text-slate-400">Counting every box score...</p>;

  if (!view.seasons.length) {
    return (
      <SurfaceCard className="text-sm text-slate-400 dark:text-slate-500">
        No box scores in the archive yet. The dynasty record book fills in once a season with played games is synced.
      </SurfaceCard>
    );
  }

  const first = view.seasons[0];
  const last = view.seasons[view.seasons.length - 1];
  const scopes: RecordScope[] = tab === 'team' ? ['teamGame', 'teamSeason'] : [tab];
  const programAlerts = view.team ? view.newRecords.filter((a) => a.team.split(' / ').includes(view.team!)) : view.newRecords;

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center gap-3">
        <div role="tablist" aria-label="Record type" className="inline-flex overflow-hidden rounded-md border border-slate-300/80 text-sm dark:border-slate-600">
          {TABS.map((t) => (
            <button
              key={t.value}
              type="button"
              role="tab"
              aria-selected={tab === t.value}
              onClick={() => setTab(t.value)}
              className={`px-3 py-1.5 font-semibold transition-colors ${
                tab === t.value
                  ? 'bg-slate-800 text-white dark:bg-slate-200 dark:text-slate-900'
                  : 'text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white'
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>
        <Select value={view.team ?? ''} onChange={chooseTeam} options={teamOptions} ariaLabel="Whose record book" searchable className="w-60" />
        <p className="ml-auto text-xs text-slate-400 dark:text-slate-500">
          {view.team ? `${view.team} games only · ` : ''}every box score {first === last ? first : `${first}–${last}`} · {view.seasons.length} season
          {view.seasons.length === 1 ? '' : 's'}
        </p>
      </div>

      {programAlerts.length > 0 && (
        <SurfaceCard>
          <h3 className="text-base font-semibold tracking-tight text-slate-950 dark:text-white">Records broken in {view.currentSeasonYear}</h3>
          <ul className="mt-2">
            {programAlerts.map((a) => (
              <AlertRow key={`${a.book}-${a.categoryKey}-${a.holder}`} alert={a} />
            ))}
          </ul>
        </SurfaceCard>
      )}

      {scopes.map((scope) => {
        const cats = view.categories.filter((c) => c.scope === scope);
        return (
          <section key={scope} className="space-y-3">
            {tab === 'team' && (
              <h3 className="text-sm font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">
                {scope === 'teamGame' ? 'Single game' : 'Single season'}
              </h3>
            )}
            {scope === 'career' && (
              <p className="text-xs text-slate-400 dark:text-slate-500">
                Careers count dynasty games only. A player who was already in school when the dynasty started is missing his earlier seasons.
              </p>
            )}
            <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
              {cats.map((c) => (
                <CategoryCard key={`${view.team ?? ''}-${c.key}`} category={c} dynastyId={dynastyId} showNew={view.seasons.length > 1} />
              ))}
            </div>
          </section>
        );
      })}
    </div>
  );
}
