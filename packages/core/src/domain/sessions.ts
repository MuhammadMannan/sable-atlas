/** Sessions, notes, and chronological campaign timeline (pure TS). */

export type SessionMeta = {
  title: string;
  sessionNumber: number;
  realDate: string; // ISO YYYY-MM-DD
  inGameDate: string;
  attendees: string[]; // member IDs
  linkedQuestIds: string[];
  linkedCharacterIds: string[];
  linkedMapIds: string[];
  linkedWikiIds: string[];
};

export type NoteMeta = {
  title: string;
  tags: string[];
  pinned?: boolean;
  date: string;
};

export type TimelineEvent = {
  id: string;
  kind: 'session' | 'wiki-event' | 'quest' | 'calendar';
  title: string;
  dateLabel: string;
  sortKey: string;
  summary: string;
  routeHint: 'sessions' | 'wiki' | 'quests' | 'calendar';
  recordId: string;
};

export function buildCampaignTimeline(events: readonly TimelineEvent[]): TimelineEvent[] {
  return [...events].sort((a, b) => a.sortKey.localeCompare(b.sortKey));
}
