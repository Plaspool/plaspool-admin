import type { Guide } from './guides';

/** What Loopy sends to the screen. Every figure here comes from the database, never from the model. */
export const ASSISTANT_NAME = 'Loopy';
export const QUESTIONS_PER_CHAT = 20;
export const QUESTION_MAX = 1500;
export const QUOTE_MAX = 400;
export const SCREEN_MAX = 4000;
export const FEEDBACK_MAX = 500;

export interface StatsBlock {
  kind: 'stats';
  title: string;
  period: string;
  rows: { label: string; value: string; change?: string; total?: boolean }[];
  note?: string;
}
export interface TableBlock {
  kind: 'table';
  title: string;
  period: string;
  columns: { label: string; numeric?: boolean }[];
  rows: string[][];
  note?: string;
}
export interface BarsBlock {
  kind: 'bars';
  title: string;
  period: string;
  rows: { name: string; size: number; value: string; sub?: string; to?: string }[];
  note?: string;
}
export interface DaysBlock {
  kind: 'days';
  title: string;
  period: string;
  /** Customers paid, in minor units. */
  days: { day: string; paid: number; orders: number }[];
  note?: string;
}
export interface DonutBlock {
  kind: 'donut';
  title: string;
  period: string;
  rows: { name: string; size: number; value: string }[];
  note?: string;
}
/** Loopy never changes anything. It hands over one of these and the person does it. */
export type LoopyGuide = Omit<Guide, 'id'>;
export interface GuideBlock {
  kind: 'guide';
  title: string;
  period: string;
  guide: LoopyGuide;
  note?: string;
}
export interface TodoBlock {
  kind: 'todo';
  title: string;
  period: string;
  rows: { title: string; detail: string; guide: LoopyGuide | null }[];
  note?: string;
}
export type AssistantBlock = StatsBlock | TableBlock | BarsBlock | DaysBlock | DonutBlock | GuideBlock | TodoBlock;

export interface AssistantMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  quote: string | null;
  blocks: AssistantBlock[];
  /** False when the answer names a figure the data did not contain. */
  checked: boolean;
  rating: 'up' | 'down' | null;
  /** Why it was liked or disliked, in the person's own words. */
  feedback: string | null;
  createdAt: number;
}

export interface AssistantChat {
  id: string;
  title: string;
  updatedAt: number;
}

export interface AssistantUsage {
  enabled: boolean;
  /** Share of today's allowance used, 0 to 100. Never rounded down, and 100 only when it is really gone. */
  you: number;
  shop: number;
  /** Nothing more can be asked until it resets. */
  spent: boolean;
  /** About how many more questions fit today, from what recent ones really cost. */
  questionsLeft: number;
  resetsAt: number;
}

export type AssistantEvent =
  | { type: 'start'; chat: AssistantChat; question: AssistantMessage }
  | { type: 'status'; text: string }
  | { type: 'block'; block: AssistantBlock }
  | { type: 'answer'; message: AssistantMessage; usage: AssistantUsage }
  | { type: 'error'; message: string; usage?: AssistantUsage };
