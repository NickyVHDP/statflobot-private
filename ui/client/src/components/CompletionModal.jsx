import { motion, AnimatePresence } from 'framer-motion';
import { AlertTriangle, CheckCircle2, LifeBuoy, MessageCircle, ShieldCheck, SkipForward, XCircle, RefreshCw } from 'lucide-react';
import { outcomeBreakdown, runFailed, runGuidance, runIncomplete, runNeedsReview, skipBreakdown } from '../lib/runGuidance.js';
import { needsSkipFeedback } from '../lib/skipFeedback.js';
import SkipFeedbackForm from './SkipFeedbackForm.jsx';

const STAT_CONFIG = [
  { key: 'processed', label: 'Clients processed', icon: CheckCircle2, color: '#a5b4fc' },
  { key: 'sent', label: 'Marked sent', icon: MessageCircle, color: '#86efac' },
  { key: 'safeSkips', label: 'Safe skips', icon: SkipForward, color: '#7dd3fc' },
  { key: 'dncSaved', label: 'DNCs saved', icon: ShieldCheck, color: '#86efac' },
  { key: 'reviewSkips', label: 'Skips to review', icon: AlertTriangle, color: '#fbbf24' },
  { key: 'failed', label: 'Failed clients', icon: XCircle, color: '#f87171' },
];

export default function CompletionModal({ stats, status, onClose, onSendReport }) {
  const run = status === 'error' ? { ...stats, status: 'failed' } : stats;
  const outcomes = outcomeBreakdown(run);
  const counts = { ...outcomes, processed: stats?.processed };
  const failedRun = runFailed(run);
  const incomplete = runIncomplete(run);
  const stopped = status === 'stopped' || ['stopped', 'browser_closed'].includes(run?.status);
  const hasFailures = status === 'error' || Number(stats?.failed ?? 0) > 0 || failedRun || run?.status === 'completed_with_errors';
  const needsReview = hasFailures || stopped || runNeedsReview(run);
  const noContacts = !needsReview && !outcomes.sent && !outcomes.safeSkips && !outcomes.dncSaved;
  const skippedDetails = skipBreakdown(run);
  const guidance = runGuidance(run);
  const showSkipFeedback = !!stats?.cloudRunId && needsSkipFeedback(stats);

  return (
    <AnimatePresence>
      <motion.div
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        exit={{ opacity: 0 }}
        className="fixed inset-0 z-50 flex items-center justify-center p-4 modal-backdrop"
      >
        <motion.div
          initial={{ opacity: 0, scale: 0.85, y: 24 }}
          animate={{ opacity: 1, scale: 1, y: 0 }}
          exit={{ opacity: 0, scale: 0.85, y: 24 }}
          transition={{ type: 'spring', stiffness: 260, damping: 22 }}
          className="w-full max-w-md rounded-2xl p-6 text-center max-h-[90vh] overflow-y-auto"
          style={{
            background: '#13131a',
            border: '1px solid #1e1e2e',
            boxShadow: '0 30px 80px rgba(0,0,0,0.7)',
          }}
        >
          {/* Animated outcome icon */}
          <motion.div
            initial={{ scale: 0, opacity: 0 }}
            animate={{ scale: 1, opacity: 1 }}
            transition={{ type: 'spring', stiffness: 200, damping: 15, delay: 0.1 }}
            className="flex items-center justify-center mb-6"
          >
            <div
              className="w-20 h-20 rounded-full flex items-center justify-center"
              style={{
                background: noContacts ? '#1e293b' : needsReview ? 'rgba(245,158,11,0.12)' : 'rgba(34,197,94,0.12)',
                border: `2px solid ${noContacts ? '#334155' : needsReview ? 'rgba(245,158,11,0.3)' : 'rgba(34,197,94,0.3)'}`,
                boxShadow: noContacts ? 'none' : `0 0 40px ${needsReview ? 'rgba(245,158,11,0.12)' : 'rgba(34,197,94,0.15)'}`,
              }}
            >
              <motion.div
                initial={{ scale: 0 }}
                animate={{ scale: 1 }}
                transition={{ type: 'spring', stiffness: 300, damping: 20, delay: 0.2 }}
              >
                {noContacts ? <SkipForward size={42} className="text-slate-400" /> : needsReview
                  ? <AlertTriangle size={42} style={{ color: '#fbbf24' }} />
                  : <CheckCircle2 size={42} className="text-green-400" />}
              </motion.div>
            </div>
          </motion.div>

          {/* Message */}
          <motion.div
            initial={{ opacity: 0, y: 10 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ delay: 0.3 }}
          >
            <h2 className="text-xl font-bold mb-2" style={{ color: '#f1f5f9' }}>
              {run?.status === 'sign_in_required' ? 'Sign-in required' : incomplete ? 'Run incomplete'
                : failedRun ? 'Run failed' : stopped ? 'Run stopped' : hasFailures ? 'Client failures'
                : needsReview ? 'This run needs review' : noContacts ? 'No contacts processed' : 'Run complete'}
            </h2>
            <p className="text-sm leading-relaxed mb-5" style={{ color: '#cbd5e1' }}>
              {guidance || (showSkipFeedback
                ? 'Review the reasons below. The optional question helps support understand what you saw.'
                : needsReview ? 'Check the recorded outcomes in Statflo before retrying.'
                : outcomes.safeSkips || outcomes.dncSaved ? 'Safe skips and confirmed DNCs are expected outcomes. No retry is needed.'
                : outcomes.sent ? 'No skips or failed clients were recorded.' : 'No new sends were recorded.')}
            </p>
            {failedRun && (
              <p className="text-xs mb-4 text-amber-300">
                The counts below cover individual clients. A run can fail even when no client failed.
              </p>
            )}
          </motion.div>

          {/* Stats grid */}
          <motion.div
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ delay: 0.4 }}
            className="grid grid-cols-3 gap-2 mb-3"
          >
            {STAT_CONFIG.map(({ key, label, icon: Icon, color }) => {
              const value = counts[key];
              const tone = value ? color : '#94a3b8';
              return (
                <div
                  key={key}
                  className="flex flex-col items-center gap-1.5 p-2 rounded-xl"
                  style={{ background: '#0a0a0f', border: '1px solid #1e1e2e' }}
                >
                  <Icon size={16} style={{ color: tone }} />
                  <span className="text-lg font-bold leading-tight" style={{ color: tone }}>
                    {outcomes.inconsistent && !value && ['safeSkips', 'dncSaved', 'reviewSkips'].includes(key) ? '—' : value ?? '—'}
                  </span>
                  <span className="text-[11px] leading-tight text-slate-400">
                    {label}
                  </span>
                </div>
              );
            })}
          </motion.div>
          <div className="text-xs text-slate-400 space-y-1 mb-5">
            {outcomes.inconsistent && <p className="text-amber-300">The recorded counts don’t match. A dash means the count could not be verified.</p>}
            {(outcomes.sent > 0 || stats?.smsSent > 0) && (
              <p>Counts are per client. {stats?.smsSent > 0 && `${stats.smsSent} ${stats.smsSent === 1 ? 'text' : 'texts'} marked sent. `}Delivery isn’t verified.</p>
            )}
          </div>

          {/* Duplicate rows notice — only shown when > 0 so it doesn't clutter normal runs */}
          {outcomes.duplicates > 0 && (
            <motion.p
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              transition={{ delay: 0.45 }}
              className="text-xs mb-5 px-3 py-2 rounded-lg"
              style={{ color: '#64748b', background: 'rgba(255,255,255,0.03)', border: '1px solid rgba(255,255,255,0.06)' }}
            >
              Duplicate rows ignored: {outcomes.duplicates} — already handled this run, not re-sent.
            </motion.p>
          )}

          {skippedDetails.length > 0 && (
            <div className="text-left rounded-xl px-4 py-3 mb-5" style={{ background: '#0a0a0f', border: '1px solid #1e1e2e' }}>
              <p className="text-xs font-semibold mb-2 text-slate-200">Skip and DNC details</p>
              {skippedDetails.map(item => (
                <div key={item.reason} className="flex justify-between gap-3 text-xs mb-1">
                  <span style={{ color: '#cbd5e1' }}>{item.label}</span>
                  <span className="font-semibold text-slate-200">{item.count}</span>
                </div>
              ))}
            </div>
          )}

          {showSkipFeedback && <SkipFeedbackForm key={stats.cloudRunId} runId={stats.cloudRunId} onClose={onClose} />}

          {/* The full failure report remains available independently of skip feedback. */}
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            transition={{ delay: 0.5 }}
          >
            {incomplete || hasFailures ? (
              <div className="space-y-3">
                <div
                  className="rounded-xl px-4 py-3 text-left"
                  style={{ background: 'rgba(99,102,241,0.08)', border: '1px solid rgba(99,102,241,0.2)' }}
                >
                  <p className="text-sm font-semibold mb-1" style={{ color: '#e2e8f0' }}>
                    Would you like to send this run to support?
                  </p>
                  <p className="text-xs" style={{ color: '#64748b', lineHeight: 1.55 }}>
                    You can review the report first and add a short explanation of what happened. Technical details stay hidden and are attached securely when you send it.
                  </p>
                </div>
                <motion.button
                  whileHover={{ scale: 1.02 }}
                  whileTap={{ scale: 0.98 }}
                  onClick={onSendReport}
                  className="w-full flex items-center justify-center gap-2 py-3 rounded-xl text-sm font-semibold text-white"
                  style={{ background: 'linear-gradient(135deg, #6366f1, #818cf8)' }}
                >
                  <LifeBuoy size={15} />
                  Review &amp; Send Report
                </motion.button>
                <button
                  onClick={onClose}
                  className="w-full py-2 text-xs font-medium"
                  style={{ color: '#64748b' }}
                >
                  {failedRun || incomplete ? 'Not now — back to dashboard' : 'Not now — start a new run'}
                </button>
              </div>
            ) : !showSkipFeedback ? (
              <motion.button
                whileHover={{ scale: 1.02 }}
                whileTap={{ scale: 0.98 }}
                onClick={onClose}
                className="w-full flex items-center justify-center gap-2 py-3 rounded-xl text-sm font-semibold text-white"
                style={{ background: 'linear-gradient(135deg, #4f46e5, #6366f1)' }}
              >
                <RefreshCw size={15} />
                Start New Run
              </motion.button>
            ) : null}
          </motion.div>
        </motion.div>
      </motion.div>
    </AnimatePresence>
  );
}
