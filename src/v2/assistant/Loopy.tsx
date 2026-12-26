import { useId } from 'react';
import lilac from './loopy-lilac.webp';
import navy from './loopy-navy.webp';

const LINE =
  'M7.8 14.2c.9 1.7 2.3 2.5 4 2.5 2.7 0 4.7-2.1 4.7-5.2 0-3.7-2.7-6.2-6.3-6.2-4 0-7 3.2-7 7.4 0 5 3.7 8.5 8.7 8.5 5.2 0 8.9-3.8 8.9-9.3 0-3.9-1.6-7-4.3-9.1';

/**
 * One line of filament whose inner end is the smile. The metal is a picture lit with the opening
 * animation's own light, and the line below uncovers it, so thinking lays it down hot and lets it cure.
 */
export function Loopy({ size = 24, busy = false, onDark = false }: { size?: number; busy?: boolean; onDark?: boolean }) {
  const id = useId();
  const metal = <image href={onDark ? lilac : navy} width="24" height="24" />;
  return (
    <svg
      className={busy ? 'loopy is-busy' : 'loopy'}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      strokeLinecap="round"
      aria-hidden="true"
      focusable="false"
    >
      <defs>
        <mask id={`${id}line`} maskUnits="userSpaceOnUse" x="0" y="0" width="24" height="24">
          <path className="loopy__line" d={LINE} pathLength="100" stroke="#fff" strokeWidth="2.8" />
        </mask>
        <mask id={`${id}crown`} maskUnits="userSpaceOnUse" x="0" y="0" width="24" height="24">
          <path d={LINE} stroke="#fff" strokeWidth="1.3" />
        </mask>
        <clipPath id={`${id}eyes`}>
          <path d="M6.7 8.2h7v4.9h-7z" />
        </clipPath>
        <linearGradient id={`${id}light`}>
          <stop offset="0" stopColor="#fff8ee" stopOpacity="0" />
          <stop offset=".5" stopColor="#fff8ee" stopOpacity=".85" />
          <stop offset="1" stopColor="#fff8ee" stopOpacity="0" />
        </linearGradient>
      </defs>
      <g mask={`url(#${id}line)`}>{metal}</g>
      <g mask={`url(#${id}crown)`}>
        <rect className="loopy__light" x="-9" y="-6" width="8" height="36" fill={`url(#${id}light)`} />
      </g>
      <g className="loopy__eyes">
        <g clipPath={`url(#${id}eyes)`}>{metal}</g>
      </g>
      {busy ? (
        <>
          <path className="loopy__heat" d={LINE} pathLength="100" stroke="#e8893a" strokeWidth="2.2" />
          <path className="loopy__heat is-tip" d={LINE} pathLength="100" stroke="#ffd9a8" strokeWidth="1.5" />
        </>
      ) : null}
    </svg>
  );
}
