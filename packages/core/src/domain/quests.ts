/** Quests, objectives, rewards, and dependency DAG validation (pure TS). */

export const QUEST_STATUSES = [
  'rumor',
  'active',
  'on-hold',
  'completed',
  'failed',
] as const;
export type QuestStatus = (typeof QUEST_STATUSES)[number];

export const QUEST_STATUS_LABELS: Record<QuestStatus, string> = {
  rumor: 'Rumor',
  active: 'Active',
  'on-hold': 'On Hold',
  completed: 'Completed',
  failed: 'Failed',
};

export type QuestObjective = {
  id: string;
  text: string;
  completed: boolean;
  audience: 'dm' | 'party' | 'public';
};

export type QuestMeta = {
  title: string;
  status: QuestStatus;
  priority: 'low' | 'normal' | 'high' | 'critical';
  questGiverId?: string | null;
  locationIds: string[];
  characterIds: string[];
  dependencyIds: string[];
  rewards: string;
  dateLabel?: string;
};

export function questProgress(objectives: readonly QuestObjective[]): {
  done: number;
  total: number;
  percent: number;
} {
  const total = objectives.length;
  const done = objectives.filter((o) => o.completed).length;
  return { done, total, percent: total === 0 ? 0 : Math.round((done / total) * 100) };
}

/** Detects whether adding `dependsOnId` as a prerequisite of `questId` introduces a cycle. */
export function wouldCreateQuestCycle(
  quests: readonly { id: string; dependencyIds: string[] }[],
  questId: string,
  dependsOnId: string,
): boolean {
  if (questId === dependsOnId) return true;
  const map = new Map(quests.map((q) => [q.id, q.dependencyIds]));
  const stack = [dependsOnId];
  const visited = new Set<string>();
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current || visited.has(current)) continue;
    if (current === questId) return true;
    visited.add(current);
    for (const next of map.get(current) ?? []) {
      stack.push(next);
    }
  }
  return false;
}
