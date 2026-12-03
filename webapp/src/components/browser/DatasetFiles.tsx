import { useState } from 'react';

import { DatasetEntry } from '../../api/types';
import { useAppStore } from '../../store/useAppStore';
import { joinServerPath } from '../../lib/paths';
import { CopyablePath } from '../shared/CopyablePath';

/** Multi-file installs (e.g. 72 forecast hours) would flood the modal; show this many until expanded. */
const VISIBLE_FILES = 10;

/**
 * Where an installed dataset lives on disk, shown as small plain text under
 * the status row, each path click-to-copy. Admins get absolute paths
 * (`/storage` carries the data directory for them only); read-only visitors
 * see paths relative to the data directory, since the server deliberately
 * hides its filesystem layout from them.
 */
export function DatasetFiles({ dataset }: { dataset: DatasetEntry }) {
  // Gate on CURRENT access too: `storage` is cached, so after an admin session drops to read-only it still holds the admin-only path.
  const dataDir = useAppStore((s) => (s.access === 'admin' ? s.storage?.path : undefined));
  const [expanded, setExpanded] = useState(false);
  if (dataset.files.length === 0) return null;

  const paths = dataset.files.map((f) => (dataDir ? joinServerPath(dataDir, f) : f));
  const shown = expanded ? paths : paths.slice(0, VISIBLE_FILES);
  const hidden = paths.length - shown.length;

  return (
    <div className="-mt-4 flex flex-col items-start gap-0.5">
      {shown.map((p) => (
        <CopyablePath key={p} path={p} />
      ))}
      {(hidden > 0 || (expanded && paths.length > VISIBLE_FILES)) && (
        <button type="button" onClick={() => setExpanded(!expanded)} className="text-xs text-accent underline">
          {expanded ? 'Show fewer files' : `Show ${hidden} more files`}
        </button>
      )}
      {!dataDir && <span className="text-xs text-muted opacity-70">relative to the plugin data directory</span>}
    </div>
  );
}
