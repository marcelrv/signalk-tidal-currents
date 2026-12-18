import { useMemo, useState } from 'react';

import { useAppStore } from '../../store/useAppStore';
import { CatalogSourceType } from '../../api/types';
import { filterRowsByInstalled, matchesFilters, rowsForSources } from '../../lib/sources';
import { TYPE_BADGE, TYPE_DETAIL, typeLabelLong } from '../../lib/waterLevel';
import { useTheme } from '../../theme/ThemeProvider';
import { THEME_COLORS, ThemePalette } from '../../theme/palette';
import { Icon } from '../shared/Icon';
import { Modal } from '../shared/Modal';

/** Currents types, in default priority order (forecast wins, then astronomical, then legacy stations). */
const TYPES: Array<{ value: CatalogSourceType; color: keyof ThemePalette }> = [
  { value: 'grib2', color: 'typeGrib2' },
  { value: 'utcef', color: 'typeUtcef' },
  { value: 'harmonic', color: 'typeHarmonic' },
];

const datasetCount = (n: number): string => `${n} ${n === 1 ? 'dataset' : 'datasets'}`;

/** Water level has its own pill (and colour) and is NOT part of "All": it only shows while selected. */
const WATER_LEVEL: CatalogSourceType = 'grib2-waterlevel';

/**
 * Quick filters shared by both List and Map views (PRD §5.1). Everything
 * lives on ONE horizontally-scrollable line: the currents type pills (each
 * with its map colour dot and row count, so they double as the map legend),
 * an "Installed" toggle (shown once anything is installed), a single "Tags"
 * chip, the currently-active tag chips, and — last, pushed to the right so it
 * doesn't read as a fourth kind of current — the Water level pill. Counts
 * follow the other active filters (tags, search, Installed), so a pill's
 * number is what the list shows when that pill alone is selected. The pills
 * use the short names (the content column is too narrow for "(GRIB2)"
 * and Water level both); the format is in the tooltip and accessible name.
 *
 * The full tag vocabulary (a dozen+ entries in the real catalog) opens in a
 * bottom sheet instead of being splashed across the screen — on a 7" helm
 * display the old tag wall consumed more height than the dataset list itself.
 */
export function QuickFilters({ availableTags }: { availableTags: string[] }) {
  const filters = useAppStore((s) => s.filters);
  const setFilters = useAppStore((s) => s.setFilters);
  const datasets = useAppStore((s) => s.datasets);
  const hasInstalled = datasets.length > 0;
  const [tagsOpen, setTagsOpen] = useState(false);
  const catalog = useAppStore((s) => s.catalog);
  const { theme } = useTheme();
  const colors = THEME_COLORS[theme];
  const waterLevelColor = colors.typeWaterLevel;
  // Per pill: the rows the list would show with only that type selected, under the other active filters.
  // `inCatalog` (unfiltered) decides whether a pill is offered at all, so a tag or search never makes one vanish.
  const { counts, allCount, inCatalog } = useMemo(() => {
    const sources = catalog?.document?.sources ?? [];
    const rowsFor = (types: Set<CatalogSourceType>) =>
      filterRowsByInstalled(
        rowsForSources(sources.filter((s) => matchesFilters(s, { ...filters, types }))),
        datasets,
        filters.installedOnly,
      ).length;
    const byType = new Map<CatalogSourceType, number>();
    for (const t of [...TYPES.map(({ value }) => value), WATER_LEVEL]) byType.set(t, rowsFor(new Set([t])));
    return { counts: byType, allCount: rowsFor(new Set()), inCatalog: new Set(sources.map((s) => s.type)) };
  }, [catalog, datasets, filters]);
  const countOf = (t: CatalogSourceType) => counts.get(t) ?? 0;
  const waterLevelActive = filters.types.has(WATER_LEVEL);

  const toggleType = (t: CatalogSourceType) => {
    const next = new Set(filters.types);
    if (next.has(t)) next.delete(t);
    else next.add(t);
    setFilters({ types: next });
  };
  const toggleTag = (tag: string) => {
    const next = new Set(filters.tags);
    if (next.has(tag)) next.delete(tag);
    else next.add(tag);
    setFilters({ tags: next });
  };

  const pillClass = (active: boolean) =>
    `min-h-9 shrink-0 rounded-full px-3.5 text-xs font-medium transition-colors ${
      active ? 'bg-accent text-bg' : 'bg-surface-2 text-muted'
    }`;

  return (
    <div className="no-scrollbar -mx-3 flex items-center gap-1.5 overflow-x-auto px-3" role="group" aria-label="Filters">
      <button
        type="button"
        onClick={() => setFilters({ types: new Set() })}
        className={pillClass(filters.types.size === 0)}
        aria-pressed={filters.types.size === 0}
        aria-label={catalog?.document ? `All currents, ${datasetCount(allCount)}` : 'All currents'}
        title="All currents datasets (water level is a separate layer)"
      >
        All
        {catalog?.document && <span className="ml-1.5 tabular-nums opacity-80">{allCount}</span>}
      </button>
      {TYPES.filter(({ value }) => inCatalog.has(value) || filters.types.has(value)).map(({ value, color }) => {
        const active = filters.types.has(value);
        return (
          <button
            key={value}
            type="button"
            onClick={() => toggleType(value)}
            className={`flex items-center gap-1.5 ${pillClass(active)}`}
            aria-pressed={active}
            aria-label={`${typeLabelLong(value)}, ${datasetCount(countOf(value))}`}
            title={TYPE_DETAIL[value]}
          >
            {/* The ring keeps the dot visible on the accent background (Forecast blue ≈ accent) and on dark red-mode pills. */}
            <span
              aria-hidden
              className={`h-2 w-2 shrink-0 rounded-full ${active ? 'ring-2 ring-bg' : 'ring-1 ring-fg/30'}`}
              style={{ backgroundColor: colors[color] }}
            />
            <span>{TYPE_BADGE[value]}</span>
            <span className="tabular-nums opacity-80">{countOf(value)}</span>
          </button>
        );
      })}
      {(hasInstalled || filters.installedOnly) && (
        <>
          <span aria-hidden className="mx-0.5 h-5 w-px shrink-0 bg-border" />
          <button
            type="button"
            onClick={() => setFilters({ installedOnly: !filters.installedOnly })}
            className={`flex items-center gap-1.5 ${pillClass(filters.installedOnly)}`}
            aria-pressed={filters.installedOnly}
          >
            <Icon name="check" className="h-3.5 w-3.5" />
            Installed
          </button>
        </>
      )}
      {/* Stay while a tag filter is active: with the type filter changed it may be the only way to clear it. */}
      {(availableTags.length > 0 || filters.tags.size > 0) && (
        <>
          <span aria-hidden className="mx-0.5 h-5 w-px shrink-0 bg-border" />
          <button
            type="button"
            onClick={() => setTagsOpen(true)}
            className={`flex items-center gap-1.5 ${pillClass(filters.tags.size > 0)}`}
            aria-haspopup="dialog"
          >
            <Icon name="tag" className="h-3.5 w-3.5" />
            Tags
            {filters.tags.size > 0 && (
              <span className="rounded-full bg-bg/25 px-1.5 text-[11px] font-semibold tabular-nums">{filters.tags.size}</span>
            )}
          </button>
          {[...filters.tags].map((tag) => (
            <button
              key={tag}
              type="button"
              onClick={() => toggleTag(tag)}
              aria-label={`Remove tag filter ${tag}`}
              className="flex min-h-9 shrink-0 items-center gap-1 rounded-full border border-accent/40 bg-accent/10 px-3 text-xs text-accent"
            >
              {tag}
              <Icon name="x" className="h-3 w-3" />
            </button>
          ))}
        </>
      )}
      {(inCatalog.has(WATER_LEVEL) || waterLevelActive) && (
        <>
          <span aria-hidden className="ml-auto mr-0.5 h-5 w-px shrink-0 bg-border" />
          <button
            type="button"
            onClick={() => toggleType(WATER_LEVEL)}
            aria-pressed={waterLevelActive}
            aria-label={`Water level, ${datasetCount(countOf(WATER_LEVEL))}`}
            title={TYPE_DETAIL[WATER_LEVEL]}
            // Not pillClass(): its text-muted would beat text-bg on the active (type-coloured) background.
            className={`flex min-h-9 shrink-0 items-center gap-1.5 rounded-full border px-3.5 text-xs transition-colors ${
              waterLevelActive ? 'font-semibold text-bg' : 'bg-surface-2 font-medium text-muted'
            }`}
            style={{ borderColor: waterLevelColor, backgroundColor: waterLevelActive ? waterLevelColor : undefined }}
          >
            <span
              aria-hidden
              className="h-2 w-2 shrink-0 rounded-full"
              style={{ backgroundColor: waterLevelActive ? 'currentColor' : waterLevelColor }}
            />
            Water level
            <span className="tabular-nums opacity-80">{countOf(WATER_LEVEL)}</span>
          </button>
        </>
      )}
      {tagsOpen && (
        <Modal title="Filter by tag" onClose={() => setTagsOpen(false)}>
          <div className="flex flex-wrap gap-2 pb-2 pt-1">
            {[...new Set([...availableTags, ...filters.tags])].sort().map((tag) => {
              const active = filters.tags.has(tag);
              return (
                <button
                  key={tag}
                  type="button"
                  onClick={() => toggleTag(tag)}
                  aria-pressed={active}
                  className={`flex min-h-11 items-center gap-1.5 rounded-full px-4 text-sm ${
                    active ? 'bg-accent font-medium text-bg' : 'bg-surface-2 text-muted'
                  }`}
                >
                  {active && <Icon name="check" className="h-3.5 w-3.5" />}
                  {tag}
                </button>
              );
            })}
          </div>
          {filters.tags.size > 0 && (
            <button type="button" onClick={() => setFilters({ tags: new Set() })} className="min-h-11 text-sm font-medium text-accent">
              Clear all tags
            </button>
          )}
        </Modal>
      )}
    </div>
  );
}
