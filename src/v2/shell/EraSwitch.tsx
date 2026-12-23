import { ERAS, ERA_LABELS, PUBLIC_ERA } from '../../../shared/commerce/era';
import { useSettings } from '../../data/settings';

/**
 * The pre-launch / launch switcher — two radios in the topbar, and the only
 * place the era is *chosen*.
 *
 * IT HOLDS NOTHING. `useSettings()` reads the device's settings document and
 * subscribes to it, so the pill is a window onto the same value `src/data/api.ts`
 * puts on every request and `Shell.tsx` keys the routed outlet on. Were this
 * component to keep its own `useState`, the three would drift: the pill would say
 * Launch while the requests kept saying `prelaunch`, which is the one failure of
 * this feature that no test of the switcher itself would ever notice.
 *
 * WHY EVERY ROLE GETS IT. It is tempting to hide the control from roles that
 * cannot see orders, the way `InstallButton` disappears when there is no install
 * to offer. Checked against `shared/roles.ts` the temptation is wrong: a content
 * writer has no orders domain but does have `products`, and the catalogue is
 * era-scoped too, so every role in the table has at least one screen the switcher
 * changes. Nothing here is chrome without its reason.
 *
 * NOT a `<select>`, though it holds two options. A select hides the answer — the
 * operator would have to open it to learn which half of history they are reading,
 * and reading the wrong half quietly is the exact mistake this control exists to
 * prevent. Radios show both names and light the live one.
 *
 * `role="group"` rather than `role="radiogroup"`: the inputs are real radios
 * sharing one `name`, so the browser already computes the group, its arrow-key
 * movement and its "1 of 2" announcements. The label is the only thing ARIA is
 * adding here, and it is the thing the bare radios cannot say.
 */
export function EraSwitch() {
  const [settings, update] = useSettings();

  /* The reminder matters more here than anywhere else on the screen. Switching
     to Launch changes what THIS window shows; it does not open the shop, which is
     `PUBLIC_ERA`'s decision and a deploy. An operator who has just been looking at
     an empty launch order list is one click from telling someone the store is
     live, so the tooltip answers that before it is asked. */
  const title =
    `You are reading ${ERA_LABELS[settings.era].toLowerCase()} data. ` +
    `Shoppers currently see the ${ERA_LABELS[PUBLIC_ERA].toLowerCase()} shop.`;

  return (
    <div className="top__era" role="group" aria-label="Show data from" title={title}>
      {ERAS.map((era) => (
        <label key={era} className={era === settings.era ? 'top__erab is-on' : 'top__erab'}>
          {/* The radio is hidden by OPACITY and absolute positioning, never by
              `display: none` — the latter drops it out of the tab order and stops
              the label from forwarding clicks, which would leave a pill that only
              works for a mouse. */}
          <input
            type="radio"
            name="plaspool-era"
            checked={era === settings.era}
            onChange={() => update({ era })}
          />
          <span>{ERA_LABELS[era]}</span>
        </label>
      ))}
    </div>
  );
}
