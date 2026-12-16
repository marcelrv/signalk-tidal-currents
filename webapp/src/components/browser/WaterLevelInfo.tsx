import { SourceRow } from '../../lib/sources';
import { currentsRowFor, datumBadge, fileForRow } from '../../lib/waterLevel';

/**
 * Water-level specifics of the detail card: the datum badge of the file (from
 * the backend's `s104` verdict), the "not chart datum" warning for native
 * model levels, and a jump to the currents source this file belongs to.
 */
export function WaterLevelInfo({ row, rows, onOpen }: { row: SourceRow; rows: SourceRow[]; onOpen: (key: string) => void }) {
  const file = fileForRow(row);
  const badge = datumBadge(file?.s104);
  const native = file?.s104?.datum === 'model_native';
  const currents = currentsRowFor(rows, row.source.currents_source_id, file?.currents_region_id);

  return (
    <div className="flex flex-col items-start gap-2">
      {badge && (
        <span
          title={badge.title}
          className={`rounded-full px-2.5 py-1 text-xs font-medium ${badge.tone === 'ok' ? 'bg-success/15 text-success' : 'bg-warn/15 text-warn'}`}
        >
          {badge.text}
        </span>
      )}
      {native && (
        <p role="note" className="text-xs text-warn">
          Model level, NOT chart datum: do not add it to charted depths
        </p>
      )}
      {currents && (
        <button type="button" onClick={() => onOpen(currents.key)} className="min-h-9 text-xs font-medium text-accent underline">
          Linked currents data: {currents.name}
        </button>
      )}
    </div>
  );
}
