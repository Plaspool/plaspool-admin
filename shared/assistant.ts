/** What the analytics assistant sends to the screen. Every figure here comes from the database, never from the model. */
export const ASSISTANT_NAME = 'Loopy';
export const QUESTIONS_PER_CHAT = 20;
export const QUESTION_MAX = 500;
export const QUOTE_MAX = 400;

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
export type AssistantBlock = StatsBlock | TableBlock | BarsBlock | DaysBlock | DonutBlock;

export interface AssistantMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  quote: string | null;
  blocks: AssistantBlock[];
  /** False when the answer names a figure the data did not contain. */
  checked: boolean;
  rating: 'up' | 'down' | null;
  createdAt: number;
}

export interface AssistantChat {
  id: string;
  title: string;
  updatedAt: number;
}

export interface AssistantUsage {
  enabled: boolean;
  /** Share of today's allowance used, 0 to 100. */
  you: number;
  shop: number;
  resetsAt: number;
}

export type AssistantEvent =
  | { type: 'start'; chat: AssistantChat; question: AssistantMessage }
  | { type: 'status'; text: string }
  | { type: 'block'; block: AssistantBlock }
  | { type: 'answer'; message: AssistantMessage; usage: AssistantUsage }
  | { type: 'error'; message: string; usage?: AssistantUsage };
