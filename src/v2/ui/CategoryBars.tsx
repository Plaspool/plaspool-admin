/**
 * The stock breakdown as share bars — the card Home and Inventory both show.
 *
 * BARS, NOT A SENTENCE. The row used to read "46 available · 46 in stock · 19
 * variants · 14 low", which is four numbers with no way to see which category the
 * shop actually is. A bar carries the only comparison the card exists for:
 * Filament is nearly the whole store, Printers is a sliver.
 *
 * THE WIDTH IS A SHARE OF THE STORE, not of the deepest category, so the bars add
 * up to something a reader can check. A bucket with nothing available gets an
 * empty bar and still prints its figure — an empty bar is a fact, an absent row
 * is not.
 *
 * ROWS ARE CONTROLS. Clicking one sets the screen's category filter, clicking it
 * again clears it, which is why `onPick` receives `''` for "whole store". The
 * screen owns that conversion (`value` is a name, or the uncategorised marker),
 * because the marker is a property of the transport and not of the data.
 *
 * RULE 2 asks a second table to be a card rather than a table. This is a card
 * holding buttons: the head row is visual alignment, so it is `aria-hidden` and
 * every button speaks its own row in full instead of leaving a screen reader to
 * navigate a grid whose cells live in another element.
 */
export interface CategoryBar {
  /** What this screen's filter sends for the bucket: a name, or `-`. */
  value: string;
  /** Display name, already spelled "Uncategorised" for the empty bucket. */
  label: string;
  available: number;
  variants: number;
  lowStock: number;
}

export function CategoryBars({
  rows,
  total,
  selected,
  onPick,
}: {
  rows: CategoryBar[];
  /** Store-wide available units — the denominator every bar is drawn against. */
  total: number;
  /** The chosen bucket's `value`, or `''` while the screen shows the whole store. */
  selected: string;
  onPick: (next: string) => void;
}) {
  return (
    <div className="catrows">
      <div className="catrow catrow--head" aria-hidden="true">
        <span className="catcol catcol--name">Category</span>
        <span className="catcol catcol--bar">Share of store</span>
        <span className="catcol catcol--num">Available</span>
        <span className="catcol catcol--num catcol--variants">Variants</span>
        <span className="catcol catcol--num">Low</span>
      </div>
      {rows.map((row) => {
        const on = selected !== '' && selected === row.value;
        const units = Math.max(0, row.available);
        const share = total > 0 ? Math.round((units / total) * 100) : 0;
        return (
          <button
            type="button"
            key={row.value}
            className={on ? 'catrow is-on' : 'catrow'}
            aria-current={on ? 'true' : undefined}
            aria-label={`${row.label}: ${units} of ${total} available units, ${row.variants} ${
              row.variants === 1 ? 'variant' : 'variants'
            }${row.lowStock > 0 ? `, ${row.lowStock} below the low stock level` : ''}`}
            onClick={() => onPick(on ? '' : row.value)}
          >
            <span className="catcol catcol--name">{row.label}</span>
            <span className="catcol catcol--bar" aria-hidden="true">
              {/* A bucket can hold a unit or two of a store of thousands, and a bar
                  that rounds to nothing reads as a broken render. The sliver says
                  "something is here" without claiming it is worth restocking. */}
              <i style={{ width: units > 0 ? `${Math.max(share, 2)}%` : '0%' }} />
            </span>
            <span className="catcol catcol--num num">{units}</span>
            <span className="catcol catcol--num catcol--variants num muted">{row.variants}</span>
            <span
              className={
                row.lowStock > 0
                  ? 'catcol catcol--num num catcol--low'
                  : 'catcol catcol--num num muted'
              }
            >
              {row.lowStock > 0 ? row.lowStock : '—'}
            </span>
          </button>
        );
      })}
    </div>
  );
}
