# Selector Inspector

## Automatic desktop run checks

Verified desktop runs include bounded, sanitized control evidence with the normal cloud history upload. No dashboard setting, file download or separate report is needed. Optional customer feedback remains separate. An offline worker, an early exit, a run with no captured interactions or an unavailable evidence service may leave only the ordinary summary. Never repeat outreach for diagnostics.

## Owner: review one run

While idle, open **Admin → User Runs**, select a run, then **Inspect controls**. The service checks owner access and the exact run ID. Run checks expire with their 30-day history. Older runs cannot be reconstructed retroactively. Files previously downloaded on v1.5.96 stay local unless shared manually; the owner can still open one via **Customer Support Reports → Selector Inspector → Open support file**.

Select a step and **Before** or **After**. Compare the attempted selector, matches, bot choice, alternative controls, click evidence and transition. A click does not prove acceptance or delivery. Missing evidence is not proof that nothing happened.

For a zero-send report, start with **Step timeline**. Focus on the last relevant Send check before the failure, not just the first transient miss. A blocked check may be followed by success. Compare with the same action’s observed step, if retained; it can come from another client or a different selector. The recorder clock and operation duration are rounded to 50 ms. A loading indicator is a scoped observation, not a readiness test. Repeated identical polls can be condensed.

- **Competing editors** or **competing buttons**: inspect the matched controls and their ancestors in the active conversation. Do not pick the first match.
- **No matching button**: compare the raw locator count with the resolver count. Filter totals count the first rejection per candidate (not unique contacts). A control in another form or with a conflicting label is not an approved fallback.
- **Draft empty**, **editor disabled**, **button disabled**, **covered**, **offscreen**, or **panel changed**: check for a later ready state and whether the panel remained valid. The timing of two observations alone does not prove cause.
- **Click without linked acceptance**: check run outcomes and verify the conversation with an authorized operator before any retry. Missing steps or a bridge error can hide a receipt. Do not rerun a list for investigation.

Select a possible alternative in the frozen map or dropdown, even if the bot did not find a match. This only records a hypothesis. It cannot activate a real control, send a message, save an activity or apply a suggested selector. **Export analysis** saves a local copy with comparisons for offline testing. Closing the view clears the analysis.

Release order: apply the run_selector_evidence migration, then deploy the API and updated privacy notice before updating the desktop. No new role or account is required. A missing or false owner flag blocks inspection.

## Reproduce offline

From the repository root with dependencies installed, use the recorded **step number** and a phase with a snapshot. The first command prints a validated fixture. The second tests a candidate CSS selector in offline headless Chrome (requires Chrome installed). Neither replays clicks.

```sh
node scripts/selector-fixture.js bundle.json 7 before
node scripts/selector-fixture.js bundle.json 7 before 'button[aria-label="Send"]'
node scripts/selector-fixture.js --compare baseline.json 11 problem.json 7 before
```

Compare `scopeMatches`, `documentMatches`, `otherRoots`, `matchedChosen` and `matchedIntended`. Node numbers are local to one snapshot. The intended control is an owner's hypothesis, not a verified target. Even a unique offline match is not verified for live use.

The third command compares two saved snapshots of the same action, operation and phase. Choose a positive baseline yourself, preferably the same attempt, mode and platform. It revalidates both snapshots. It compares recorded counts for approved hints, not local node IDs or private values. A null side means no comparable measurement. Different selectors, missing samples and partial evidence can invalidate a comparison. Confirm any change using synthetic success and refusal cases before shipping.

Only approved structural attributes, relative geometry, static locators and outcome metadata are retained. No page HTML, message bodies, screenshots, identifiers from customer records, credentials, URLs or network payloads are exported. Capture is bounded (up to 160 events and 5 MiB in worker-side buffering, at most 128 KiB in the saved bundle, including summaries). Check `dropped` and snapshot `limited`: repeated probes can be condensed, unrecognized attributes omitted, and inaccessible frames, closed shadow roots or page transitions may leave gaps. Reconstructed layout is approximate and does not reproduce timing, application logic or text-based matching.
