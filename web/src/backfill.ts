import type { Turn, TurnData } from './types';

/**
 * Cards whose run ended while no tab was watching. The service keeps a run's output in memory only,
 * so after a restart it knows the run finished but not what it said. The transcript does.
 */
export const needsAnswer = (t: TurnData | undefined): t is TurnData =>
  !!t && !t.slice && !t.transcriptChecked && !t.blocks.length && ['done', 'error', 'stopped', 'interrupted'].includes(t.status);

/** Clock slack between the card, the run and the transcript (all on this computer). */
const SLACK = 2_000;

/** The transcript turn a card asked for: the first one that started while its run was going. */
export function findTurn(turns: Turn[], card: Pick<TurnData, 'startedAt' | 'endedAt' | 'prompt'>): Turn | undefined {
  return turns.find((t) => {
    const at = Date.parse(t.startedAt || '');
    if (!(at >= card.startedAt - SLACK)) return false;
    // Without an end time any later turn would qualify, so the question has to match as well.
    return card.endedAt ? at <= card.endedAt : t.prompt.includes(card.prompt.trim().slice(0, 500));
  });
}

/** A transcript turn as card blocks: its steps, then the answer (if there is one). */
export function turnBlocks(t: Turn): TurnData['blocks'] {
  const steps: TurnData['blocks'] = t.steps?.length
    ? t.steps.map((b, i) => (b.type === 'text' ? b : { type: 'tool', id: `${t.id}-${i}`, name: b.name, summary: b.summary, state: 'done' }))
    : t.tools.map((x, i) => ({ type: 'tool', id: `${t.id}-${i}`, name: x.name, summary: x.summary, state: 'done' }));
  return t.response ? [...steps, { type: 'text', text: t.response }] : steps;
}
