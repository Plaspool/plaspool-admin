const MONEY = /₦\s?([\d,]+(?:\.\d+)?)/g;
const PERCENT = /(\d+(?:\.\d+)?)\s?%/g;
const COUNT = /(?<![₦\d.,])(\d[\d,]*)\s+(?:(?:paid|new|returning|repeat|different|unique|active)\s+)?(?:orders?|items?|customers?|buyers?|people|units?|products?|categories|days?)\b/gi;

const numbers = (text: string, pattern: RegExp) => [...text.matchAll(pattern)].map((m) => ({ said: m[0], n: Number(m[1]!.replace(/,/g, '')) }));
const plain = (text: string) => text.replace(/\*\*/g, '').replace(/₦\s+/g, '₦');

/** Figures whose name matters: calling profit "what you kept" is wrong even though the number is real. */
type Thing = 'orders' | 'items' | 'customers';
const thingIn = (words: string): Thing | null =>
  /customers?|buyers?|people|more than once/i.test(words) ? 'customers' : /orders?/i.test(words) ? 'orders' : /items?|units?/i.test(words) ? 'items' : null;

interface Named {
  kept: Set<number>;
  profit: Set<number>;
}

export class Evidence {
  private money = new Set<number>();
  private percents: number[] = [];
  private counts = new Set<number>();
  private things: Record<Thing, Set<number>> = { orders: new Set(), items: new Set(), customers: new Set() };
  private named: Named = { kept: new Set(), profit: new Set() };

  addText(text: string): void {
    for (const { said, n } of numbers(plain(text), COUNT)) {
      const thing = thingIn(said);
      if (thing) this.things[thing].add(n);
    }
    for (const [, part, rest] of text.matchAll(/\b(\d+) of (\d+ \w+)/g)) {
      const thing = thingIn(rest!);
      if (thing) this.things[thing].add(Number(part));
    }
    for (const { n } of numbers(text, MONEY)) this.money.add(n);
    for (const { n } of numbers(text, PERCENT)) this.percents.push(n);
    for (const { n } of numbers(text, /(?<![\d.,])(\d[\d,]*)(?![\d.])/g)) this.counts.add(n);
  }

  addData(data: unknown): void {
    this.addText(JSON.stringify(data));
    this.walk(data);
  }

  private walk(value: unknown): void {
    if (Array.isArray(value)) return value.forEach((v) => this.walk(v));
    if (!value || typeof value !== 'object') return;
    const row = value as Record<string, unknown>;
    if (typeof row.label === 'string') this.name(row.label, [row.value, row.first, row.second]);
    for (const [key, v] of Object.entries(row)) {
      if (typeof v === 'object') this.walk(v);
      else this.name(key, [v]);
    }
  }

  private name(label: string, values: unknown[]): void {
    const thing = /per |average/i.test(label) ? null : thingIn(label);
    if (thing) {
      for (const v of values) {
        const n = /^(\d[\d,]*)(?![\d,.%])/.exec(String(v ?? ''))?.[1];
        if (n) this.things[thing].add(Number(n.replace(/,/g, '')));
      }
    }
    const set = /^you ?kept/i.test(label) ? this.named.kept : /^profit(?! margin)/i.test(label) ? this.named.profit : null;
    if (set) for (const v of values) if (typeof v === 'string') for (const { n } of numbers(v, MONEY)) set.add(n);
  }

  /** What is wrong with a sentence, in words the model can act on. Empty when every figure holds up. */
  problems(sentence: string): string[] {
    const text = plain(sentence);
    const found: string[] = [];
    for (const { said, n } of numbers(text, MONEY)) if (!this.money.has(n)) found.push(`${said} is not in the data`);
    for (const { said, n } of numbers(text, PERCENT)) {
      const places = /\.(\d+)/.exec(said)?.[1]?.length ?? 0;
      if (!this.percents.some((p) => Number(p.toFixed(places)) === n)) found.push(`${said} is not in the data`);
    }
    for (const { said, n } of numbers(text, COUNT)) {
      const thing = thingIn(said);
      const known = thing && this.things[thing].size > 0 ? this.things[thing] : this.counts;
      if (!known.has(n)) found.push(`"${said}" is not in the data`);
    }
    const { kept, profit } = this.named;
    const mislabelled = (pattern: RegExp, set: Set<number>, name: string) => {
      if (set.size) for (const { said, n } of numbers(text, pattern)) if (!set.has(n)) found.push(`"${said}" is wrong, that figure is not ${name}`);
    };
    mislabelled(/\bkept\s+₦([\d,]+(?:\.\d+)?)/gi, kept, 'what the shop kept');
    mislabelled(/₦([\d,]+(?:\.\d+)?)\s+(?:in |of |as )?profit\b/gi, profit, 'the profit');
    mislabelled(/\bprofit\s+(?:was|is|of|were|came to)\s+₦([\d,]+(?:\.\d+)?)/gi, profit, 'the profit');
    return found;
  }
}

const sentences = (line: string) => line.split(/(?<=[.!?]\**)\s+(?=[A-Z₦*\d])/);

export const problemsIn = (text: string, evidence: Evidence): string[] => text.split('\n').flatMap((line) => sentences(line).flatMap((s) => evidence.problems(s)));

/** The answer without any sentence that says something the data does not. */
export const keepProven = (text: string, evidence: Evidence): string =>
  text
    .split('\n')
    .map((line) => (line.trim() ? sentences(line).filter((s) => evidence.problems(s).length === 0).join(' ') : ''))
    .filter((line, i, all) => line.trim() || (i > 0 && all[i - 1]?.trim()))
    .join('\n')
    .trim();
