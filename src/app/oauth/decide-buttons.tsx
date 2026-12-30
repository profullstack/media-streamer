'use client';

import { useState } from 'react';

/** Allow and Deny. `ask` is what is being decided: the app's own request, or a terminal's code. */
export function DecideButtons({ ask, canAllow }: { ask: Record<string, string>; canAllow: boolean }): React.ReactElement {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState('');

  const decide = async (approve: boolean): Promise<void> => {
    setBusy(true);
    setError('');
    try {
      const response = await fetch('/oauth/decide', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...ask, approve }) });
      const answer = (await response.json()) as { redirect?: string; done?: boolean; error?: string };
      if (answer.redirect) {
        window.location.assign(answer.redirect);
        return;
      }
      if (!answer.done) throw new Error(answer.error ?? 'That did not work. Try again.');
      setDone(approve ? 'Allowed. Go back to the terminal.' : 'Denied. You can close this page.');
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : 'That did not work. Try again.');
      setBusy(false);
    }
  };

  if (done) return <p role="status" className="text-text-primary">{done}</p>;
  return (
    <div className="space-y-3">
      {error ? <p role="alert" className="text-status-error">{error}</p> : null}
      <div className="flex gap-3">
        {canAllow ? (
          <button type="button" disabled={busy} onClick={() => void decide(true)} className="flex-1 rounded-lg bg-accent-primary px-4 py-2 font-medium text-white hover:bg-accent-primary/90 disabled:opacity-50">
            Allow
          </button>
        ) : null}
        <button type="button" disabled={busy} onClick={() => void decide(false)} className="flex-1 rounded-lg border border-border px-4 py-2 font-medium text-text-primary hover:bg-bg-hover disabled:opacity-50">
          Deny
        </button>
      </div>
    </div>
  );
}
