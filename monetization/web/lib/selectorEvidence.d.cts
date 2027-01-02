export function cleanRunEvidence(input: unknown, runId: string): {
  schema: 'statflobot.selector.v1'; runId: string; localOnly: false;
  events: unknown[]; summary: string[]; dropped: number;
} | null;
