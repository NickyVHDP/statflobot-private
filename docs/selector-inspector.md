# Selector Inspector

## Customer: optional support details

1. With permission, open **Dashboard → Support details** and select **Save extra details for my next run only**. This is off by default and resets after a launch request. **Start Run is still live** and can send messages or log activities. Never start or repeat outreach just for diagnostics.
2. After the run finishes or stops, choose **Review support details** from the run summary or dashboard. Use **Review saved details** after a reload. Sign in to the same account. If the run is still finishing, wait and check again.
3. Review the summary and expand **Preview exact JSON** to see the file contents. Choose **Discard details**, or acknowledge review and choose **Download support file**. Share it manually only through an approved private channel. No inspection, comparison or target selection is required. The file is not sent automatically or attached to the regular support report.

The latest capture stays in local memory until discarded, replaced by another run, or the desktop service exits. Discarding does not remove downloaded copies. The bundle uses the cloud run ID when available, otherwise a local run reference (`localOnly`). Treat it as private.

## Owner: review a shared file

Open **Admin → Customer Support Reports → Selector Inspector → Open support file** while idle in the desktop app. The desktop service checks owner access again and validates the file locally. Match its run ID to the relevant run; opening a file neither associates it with an open ticket nor sends a notification.

Select a step and **Before** or **After**. Compare the attempted selector, matches, bot choice, alternative controls, click evidence and transition. A click does not prove acceptance or delivery. Missing evidence is not proof that nothing happened.

Select a possible alternative in the frozen map or dropdown, even if the bot did not find a match. This only records a hypothesis. It cannot activate a real control, send a message, save an activity or apply a suggested selector. **Export analysis** saves a local copy with comparisons for offline testing. Closing the view clears the analysis.

Release order: deploy the authenticated account API with the owner flag before updating the desktop. No new role or account is required. A missing or false owner flag blocks inspection.

## Reproduce offline

From the repository root with dependencies installed, use the recorded **step number** and a phase with a snapshot. The first command prints a validated fixture. The second tests a candidate CSS selector in offline headless Chrome (requires Chrome installed). Neither replays clicks.

```sh
node scripts/selector-fixture.js bundle.json 7 before
node scripts/selector-fixture.js bundle.json 7 before 'button[aria-label="Send"]'
```

Compare `scopeMatches`, `documentMatches`, `otherRoots`, `matchedChosen` and `matchedIntended`. Node numbers are local to one snapshot. The intended control is an owner's hypothesis, not a verified target. Even a unique offline match is not verified for live use.

Only approved structural attributes, relative geometry, static locators and outcome metadata are retained. No page HTML, message bodies, screenshots, identifiers from customer records, credentials, URLs or network payloads are exported. Capture is bounded (up to 160 events and 5 MiB of event data). Check `dropped` and snapshot `limited`: repeated probes can be condensed, unrecognized attributes omitted, and inaccessible frames, closed shadow roots or page transitions may leave gaps. Reconstructed layout is approximate and does not reproduce timing, application logic or text-based matching.
