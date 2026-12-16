import { useMemo } from 'react';

import { DatasetEntry } from '../../api/types';
import { useAppStore } from '../../store/useAppStore';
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

  const rows = useMemo(() => rowsForSources((catalog?.document?.sources ?? []).filter((s) => isKnownSourceType(s.type))), [catalog]);
  const installs = useMemo(() => waterLevelDatasets(datasets).filter((d) => !d.id.startsWith('orphan:')), [datasets]);
  const grids = useMemo(() => new Map(datasets.filter(isSeparationDataset).map((d) => [d.id, d])), [datasets]);

  if (installs.length === 0) return null;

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
      <ul className="flex flex-col gap-1.5">
        {installs.map((d) => {
          const row = rowForDataset(rows, d);
          const name = row?.name ?? d.name;
          const tag = companionTag(d);
          const deps = (d.datumDeps ?? []).map((id) => grids.get(id)?.name ?? id);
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
              </button>
              <DeleteDatasetButton id={d.id} name={name} sizeBytes={d.sizeBytes} />
            </li>
          );
        })}
      </ul>
      <p className="text-xs text-muted">Not part of the currents priority above; its order comes with a later update.</p>
    </section>
  );
}
