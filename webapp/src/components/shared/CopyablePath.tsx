import { useEffect, useRef, useState } from 'react';

import { copyText } from '../../lib/paths';
import { Icon } from './Icon';

/**
 * A file path shown in full (wrapping, monospace) that copies itself to the
 * clipboard on click. When copying fails (no clipboard access at all) the
 * text is selected instead, so Ctrl/Cmd-C still works.
 */
export function CopyablePath({ path }: { path: string }) {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const textRef = useRef<HTMLSpanElement>(null);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);

  const onClick = async () => {
    const ok = await copyText(path);
    if (!ok && textRef.current) {
      const range = document.createRange();
      range.selectNodeContents(textRef.current);
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
    }
    setState(ok ? 'copied' : 'failed');
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setState('idle'), ok ? 1500 : 4000);
  };

  return (
    <button
      type="button"
      onClick={() => void onClick()}
      title={state === 'failed' ? 'Copy not available — text selected, press Ctrl/Cmd-C' : 'Click to copy'}
      className="group inline text-left text-xs text-muted hover:text-fg"
    >
      <span ref={textRef} className="break-all">
        {path}
      </span>
      <span className="ml-1 inline-flex items-center gap-0.5 align-middle" aria-live="polite">
        <Icon
          name={state === 'copied' ? 'check' : 'copy'}
          className={`h-3.5 w-3.5 ${state === 'idle' ? 'opacity-50 group-hover:opacity-100' : 'text-success'}`}
        />
        {state === 'copied' && <span className="text-success">Copied</span>}
        {state === 'failed' && <span>Press Ctrl/Cmd-C</span>}
      </span>
    </button>
  );
}
