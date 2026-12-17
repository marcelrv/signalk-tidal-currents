import { useState } from 'react';

import { READ_ONLY_HINT, useAppStore, useReadOnly } from '../../store/useAppStore';
import { usePolling } from '../../hooks/usePolling';
import { useDownloadProgress } from '../../hooks/useDownloadProgress';
import { CatalogSource } from '../../api/types';
import {
  DisplayStatus,
  downloadKeyFor,
  downloadSelector,
  hasUnknownSizeRisk,
  totalSizeBytes,
  wouldExceedDiskThreshold,
} from '../../lib/sources';
import { formatBytes } from '../../lib/format';
import { Modal } from '../shared/Modal';
import { Icon } from '../shared/Icon';

/** 1-click download with progress (PRD §5.1): row/card button → downloading (progress %) → done. Progress is pushed via SSE with a polling fallback (PRD §9 Phase 2) — the job may have been started elsewhere (e.g. the Update-All banner), not necessarily by this button instance. */
export function DownloadButton({
  source,
  regionId,
  fileType,
  variant,
  status,
}: {
  source: CatalogSource;
  /** Present when this button represents one region of a multi-region source — passed through as the download selector's region_id. */
  regionId?: string;
  /** Present when that region has both a forecast and a nowcast file (real NOAA catalog shape) — region_id alone wouldn't uniquely select one. */
  fileType?: 'forecast' | 'nowcast';
  /** Present when region_id + fileType alone still resolve to more than one file (e.g. BSH's +24h/+48h/+72h forecast-day files). */
  variant?: string;
  status: DisplayStatus;
}) {
  const startDownload = useAppStore((s) => s.startDownload);
  const readOnly = useReadOnly();
  const pollDownload = useAppStore((s) => s.pollDownload);
  const downloads = useAppStore((s) => s.downloads);
  const storage = useAppStore((s) => s.storage);
  // A water-level region posts only { sourceId, region_id } — the same selector keys the job.
  const selector = downloadSelector(source, regionId, fileType, variant);
  const jobId =
    useAppStore((s) => s.jobIdBySource[downloadKeyFor(source.id, selector?.region_id, selector?.type, selector?.variant)]) ?? null;
  const [confirmingOverfull, setConfirmingOverfull] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const job = jobId ? downloads[jobId] : undefined;
  const active = job && (job.state === 'queued' || job.state === 'active');

  const fellBackToPolling = useDownloadProgress(active ? jobId : null);
  usePolling(
    () => {
      if (jobId) pollDownload(jobId).catch(() => undefined); // next tick retries
    },
    active && fellBackToPolling ? 800 : null,
  );

  const begin = async () => {
    setError(null);
    try {
      // Anything already installed (active, stale or broken) is a refresh: it must not turn a companion into
      // the user's own install. Only a row that is not installed makes a plain install.
      await startDownload(source.id, selector, status !== 'not-installed' ? { refresh: true } : undefined);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const sizeBytes = totalSizeBytes(source);
  const unknownSizeRisk = hasUnknownSizeRisk(sizeBytes, storage);

  const handleClick = () => {
    if (wouldExceedDiskThreshold(sizeBytes, storage) || unknownSizeRisk) {
      setConfirmingOverfull(true);
      return;
    }
    void begin(); // reports its own errors via setError
  };

  if (active) {
    const pct = job.totalBytes ? Math.min(100, Math.round((job.bytes / job.totalBytes) * 100)) : null;
    return (
      <span
        role="status"
        aria-label="Downloading"
        className="inline-flex min-h-9 min-w-14 shrink-0 items-center justify-center rounded-full border border-accent/40 bg-accent/10 px-2.5 text-xs font-medium text-accent tabular-nums motion-safe:animate-pulse"
      >
        {pct !== null ? `${pct}%` : formatBytes(job.bytes)}
      </span>
    );
  }

  // A job that failed AFTER being queued (a real download/network error, not
  // a rejected startDownload() call) leaves `job` sitting in `state: 'error'`
  // indefinitely — `jobId` only changes on the NEXT attempt for this exact
  // row (see downloadKeyFor), so this is stable until then. Without surfacing
  // it here, the row just reverts to its pre-click appearance the moment the
  // job leaves `active`, looking exactly like the click did nothing — this is
  // what made "Update"/"Update all" appear to silently fail on rows whose
  // background job errored (e.g. a 404 on every cycle candidate).
  const jobError = job?.state === 'error' ? (job.error ?? 'Download failed') : null;

  if (status === 'active' && !jobError) {
    return (
      <span
        aria-label="Installed"
        title="Installed"
        className="inline-flex min-h-9 min-w-9 shrink-0 items-center justify-center text-success"
      >
        <Icon name="check" className="h-4.5 w-4.5" />
      </span>
    );
  }

  const label = jobError ? 'Retry' : status === 'update-available' ? 'Update' : status === 'error' ? 'Retry' : 'Get';
  return (
    <div className="flex shrink-0 flex-col items-end gap-1">
      <button
        type="button"
        aria-label={`${label} ${source.name}`}
        disabled={readOnly}
        title={readOnly ? READ_ONLY_HINT : undefined}
        className={`flex min-h-9 disabled:opacity-50 items-center gap-1.5 rounded-full px-3.5 text-xs font-semibold ${
          jobError || status === 'error'
            ? 'bg-danger/15 text-danger'
            : status === 'update-available'
              ? 'bg-warn/15 text-warn'
              : 'bg-accent text-bg'
        }`}
        onClick={handleClick}
      >
        <Icon name="download" className="h-3.5 w-3.5" />
        {label}
      </button>
      {(error ?? jobError) && (
        <span role="alert" className="max-w-[14rem] text-right text-xs text-danger">
          {error ?? jobError}
        </span>
      )}
      {confirmingOverfull && (
        <Modal title="Disk almost full" onClose={() => setConfirmingOverfull(false)}>
          <p className="mb-4 text-sm text-muted">
            {unknownSizeRisk
              ? `${source.name}'s download size can't be known ahead of time (forecast cycle file), and this disk is already over 75% full. Ensure you have enough free space before continuing.`
              : `Downloading ${source.name} (${formatBytes(sizeBytes)}) would push this disk past 90% full. Continue anyway?`}
          </p>
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setConfirmingOverfull(false)}
              className="min-h-11 rounded-full px-4 text-sm font-medium text-muted hover:bg-surface-2"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={() => {
                setConfirmingOverfull(false);
                void begin();
              }}
              disabled={readOnly}
              title={readOnly ? READ_ONLY_HINT : undefined}
              className="min-h-11 rounded-full bg-accent px-4 text-sm font-medium text-bg disabled:opacity-50"
            >
              Download anyway
            </button>
          </div>
        </Modal>
      )}
    </div>
  );
}
