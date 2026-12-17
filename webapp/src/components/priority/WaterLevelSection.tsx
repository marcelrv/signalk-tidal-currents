import { useMemo, useState } from 'react';

import { DatasetEntry } from '../../api/types';
import { READ_ONLY_HINT, useAppStore, useReadOnly } from '../../store/useAppStore';
import { rowForDataset, rowsForSources } from '../../lib/sources';
import { formatBytes } from '../../lib/format';
import { isSeparationDataset, isKnownSourceType, waterLevelDatasets } from '../../lib/waterLevel';
import { DeleteDatasetButton } from '../shared/DeleteDatasetButton';

/**
 * Installed water-level data (S-104), apart from the currents priority stack.
 * Read-only: no ordering (that comes with a later subproject), only open and
 * delete. A water level fetched automatically with its currents region carries
 * an "auto, with …" tag; the datum-separation grids it uses are not rows of
 * their own but a small line under it.
 */
export function WaterLevelSection({ onSelected }: { onSelected?: () => void }) {
  const datasets = useAppStore((s) => s.datasets);
  const catalog = useAppStore((s) => s.catalog);
  const select = useAppStore((s) => s.select);
  const startDownload = useAppStore((s) => s.startDownload);
  const readOnly = useReadOnly();
  const downloads = useAppStore((s) => s.downloads);
  // The job each Repair started (by install id): its progress and its failure show on the row.
  const [repairJobs, setRepairJobs] = useState<Record<string, string>>({});
  const [repairErrors, setRepairErrors] = useState<Record<string, string>>({});

  const rows = useMemo(() => rowsForSources((catalog?.document?.sources ?? []).filter((s) => isKnownSourceType(s.type))), [catalog]);
  const installs = useMemo(() => waterLevelDatasets(datasets).filter((d) => !d.id.startsWith('orphan:')), [datasets]);
  // Unmanaged files under waterlevel/ (water level and datum grids alike): nothing else lists them.
  const orphans = useMemo(() => datasets.filter((d) => d.id.startsWith('orphan:waterlevel:')), [datasets]);
  const grids = useMemo(() => new Map(datasets.filter(isSeparationDataset).map((d) => [d.id, d])), [datasets]);

  // Tracked grids no water-level install lists any more (a failed cascade, a catalog change): still on disk, so removable here.
  const unusedGrids = useMemo(() => {
    const used = new Set(installs.flatMap((d) => d.datumDeps ?? []));
    // `inUse` is the backend's own answer (datumDeps or catalog resolution); the local set only covers an older server.
    return [...grids.values()].filter((g) => !g.id.startsWith('orphan:') && (g.inUse === undefined ? !used.has(g.id) : !g.inUse));
  }, [installs, grids]);

  if (installs.length === 0 && orphans.length === 0 && unusedGrids.length === 0) return null;

  const companionTag = (d: DatasetEntry): string | null => {
    if (d.origin !== 'companion') return null;
    const link = d.companionOf;
    const currents = link ? rows.find((r) => r.source.id === link.sourceId && r.regionId === link.regionId) : undefined;
    const with_ = currents?.name ?? (link ? (rows.find((r) => r.source.id === link.sourceId)?.source.name ?? link.regionId) : null);
    return with_ ? `auto, with ${with_}` : 'auto';
  };

  return (
    <section aria-label="Water level" className="flex flex-col gap-2">
      <h3 className="text-sm font-semibold">Water level</h3>
      {installs.length > 0 && (
        <ul className="flex flex-col gap-1.5">
          {installs.map((d) => {
            const row = rowForDataset(rows, d);
            const name = row?.name ?? d.name;
            const tag = companionTag(d);
            // A grid that is stale or whose file is gone is said so: the water level may not convert until it is refreshed.
            const repairJob = repairJobs[d.id] ? downloads[repairJobs[d.id]] : undefined;
            const repairActive = repairJob?.state === 'queued' || repairJob?.state === 'active';
            const repairError = repairErrors[d.id] || (repairJob?.state === 'error' ? (repairJob.error ?? 'Repair failed') : '');
            const gridBroken = (d.datumDeps ?? []).some((id) => {
              const g = grids.get(id);
              return !g || g.status === 'error';
            });
            const deps = (d.datumDeps ?? []).map((id) => {
              const g = grids.get(id);
              if (!g) return `${id} (missing)`;
              return g.status === 'update-available'
                ? `${g.name} (update available)`
                : g.status === 'error'
                  ? `${g.name} (file missing)`
                  : g.name;
            });
            return (
              <li key={d.id} className="flex items-center gap-1 rounded-xl border border-border bg-surface px-2 py-1">
                <button
                  type="button"
                  onClick={() => {
                    if (row) {
                      select(row.key);
                      onSelected?.();
                    }
                  }}
                  className="flex min-h-11 min-w-0 flex-1 flex-col justify-center rounded-lg px-1.5 text-left"
                >
                  <span className="truncate text-sm font-medium leading-tight">{name}</span>
                  <span className="truncate text-xs text-muted">
                    {formatBytes(d.sizeBytes)}
                    {tag && ` · ${tag}`}
                  </span>
                  {deps.length > 0 && <span className="truncate text-[11px] text-muted opacity-80">Datum grid: {deps.join(', ')}</span>}
                  {repairError && (
                    <span role="alert" className="truncate text-[11px] text-danger">
                      {repairError}
                    </span>
                  )}
                </button>
                {gridBroken && !repairActive && (
                  <button
                    type="button"
                    disabled={readOnly}
                    title={readOnly ? READ_ONLY_HINT : 'Download this water level again; its datum grid is fetched with it'}
                    onClick={() => {
                      setRepairErrors((e) => ({ ...e, [d.id]: '' }));
                      startDownload(d.catalogSourceId ?? '', d.regionId ? { region_id: d.regionId } : undefined, { refresh: true }).then(
                        (jobId) => setRepairJobs((j) => ({ ...j, [d.id]: jobId })),
                        (e: unknown) => setRepairErrors((r) => ({ ...r, [d.id]: e instanceof Error ? e.message : String(e) })),
                      );
                    }}
                    className="min-h-11 shrink-0 rounded-full px-3 text-sm font-medium text-accent disabled:opacity-50"
                  >
                    Repair
                  </button>
                )}
                {repairActive && (
                  <span role="status" className="shrink-0 text-xs text-accent motion-safe:animate-pulse">
                    Repairing…
                  </span>
                )}
                <DeleteDatasetButton id={d.id} name={name} sizeBytes={d.sizeBytes} />
              </li>
            );
          })}
        </ul>
      )}
      {unusedGrids.length > 0 && (
        <>
          <h4 className="text-xs font-semibold text-muted">Unused datum grids</h4>
          <ul className="flex flex-col gap-1.5">
            {unusedGrids.map((g) => (
              <li key={g.id} className="flex items-center gap-2 rounded-xl border border-border px-3 py-1">
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-medium">{g.name}</span>
                  <span className="block text-xs text-muted tabular-nums">{formatBytes(g.sizeBytes)}</span>
                </span>
                <DeleteDatasetButton id={g.id} name={g.name} sizeBytes={g.sizeBytes} />
              </li>
            ))}
          </ul>
        </>
      )}
      {orphans.length > 0 && (
        <>
          <h4 className="text-xs font-semibold text-muted">Unmanaged water-level files</h4>
          <ul className="flex flex-col gap-1.5">
            {orphans.map((d) => (
              <li key={d.id} className="flex items-center gap-2 rounded-xl border border-border px-3 py-1">
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-medium">{d.name}</span>
                  <span className="block text-xs text-muted tabular-nums">
                    {isSeparationDataset(d) ? 'Datum grid · ' : ''}
                    {formatBytes(d.sizeBytes)}
                  </span>
                </span>
                <DeleteDatasetButton id={d.id} name={d.name} sizeBytes={d.sizeBytes} />
              </li>
            ))}
          </ul>
        </>
      )}
      {installs.length > 0 && (
        <p className="text-xs text-muted">Not part of the currents priority above; its order comes with a later update.</p>
      )}
    </section>
  );
}
