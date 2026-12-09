import { useState } from 'react';
import { Loader2, ShieldCheck } from 'lucide-react';
import { sendSkipFeedback } from '../lib/cloudApi.js';
import { SKIP_FEEDBACK_CHOICES } from '../lib/skipFeedback.js';

export default function SkipFeedbackForm({ runId, onClose }) {
  const [answer, setAnswer] = useState('');
  const [note, setNote] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');

  async function send() {
    if (!answer || sending) return;
    setSending(true);
    setError('');
    try {
      const result = await sendSkipFeedback(runId, answer, note.trim());
      if (result.cloudReportPersisted) {
        onClose();
        return;
      }
      // An accepted email is not a saved owner-dashboard record.
      setError('Your feedback was emailed, but could not be saved in support history. You can close this summary.');
    } catch (err) {
      setError(err.message || 'Feedback could not be sent. Please try again or choose Not now.');
    } finally {
      setSending(false);
    }
  }

  return (
    <section className="text-left mb-5" aria-label="Optional feedback about skipped contacts">
      <fieldset disabled={sending}>
        <legend className="text-sm font-semibold mb-2" style={{ color: '#e2e8f0' }}>
          Quick check about the skips <span className="text-xs font-normal ml-1" style={{ color: '#94a3b8' }}>Optional</span>
        </legend>
        <p className="text-sm mb-3" style={{ color: '#cbd5e1' }}>
          Did Statflo show a notice asking you to wait before sending another message?
        </p>
        <div className="space-y-2">
          {SKIP_FEEDBACK_CHOICES.map(choice => (
            <label key={choice.value} className="flex items-center gap-3 rounded-xl px-3 py-3 text-sm cursor-pointer" style={{ color: '#e2e8f0', background: answer === choice.value ? 'rgba(99,102,241,0.16)' : '#0a0a0f', border: `1px solid ${answer === choice.value ? '#6366f1' : '#2a2a3b'}` }}>
              <input type="radio" name={`skip-feedback-${runId}`} value={choice.value} checked={answer === choice.value} onChange={() => setAnswer(choice.value)} style={{ accentColor: '#6366f1' }} />
              <span>{choice.label}</span>
            </label>
          ))}
        </div>
        <label className="block text-xs mt-4" style={{ color: '#cbd5e1' }}>
          Anything else you noticed? <span style={{ color: '#94a3b8' }}>Optional</span>
          <textarea value={note} onChange={event => setNote(event.target.value.slice(0, 1000))} maxLength={1000} rows={2} placeholder="Tell us what you saw. Leave out customer names, numbers and messages." className="w-full mt-2 rounded-xl px-3 py-2 text-sm resize-y" style={{ background: '#0a0a0f', border: '1px solid #2a2a3b', color: '#e2e8f0' }} />
        </label>
      </fieldset>
      <p className="flex items-start gap-2 text-xs mt-3" style={{ color: '#94a3b8', lineHeight: 1.5 }}>
        <ShieldCheck size={14} className="shrink-0 mt-0.5" />
        Run details are attached automatically. Your answer won’t change messaging rules.
      </p>
      <div className="flex flex-wrap justify-end gap-2 mt-4">
        <button type="button" onClick={onClose} disabled={sending} className="rounded-xl px-4 py-3 text-sm disabled:opacity-50" style={{ background: '#0a0a0f', border: '1px solid #2a2a3b', color: '#cbd5e1' }}>Not now</button>
        <button type="button" onClick={send} disabled={!answer || sending} className="flex items-center gap-2 rounded-xl px-4 py-3 text-sm font-semibold text-white disabled:opacity-40" style={{ background: '#4f46e5' }}>
          {sending && <Loader2 size={14} className="animate-spin" />} Send feedback &amp; close
        </button>
      </div>
      {error && <p role="alert" className="text-xs mt-3" style={{ color: '#fca5a5' }}>{error}</p>}
    </section>
  );
}
