/** Our own helper: the loop from the PlaSpool logo, with a face. */
export function Loopy({ size = 28, busy = false }: { size?: number; busy?: boolean }) {
  return (
    <svg className={busy ? 'loopy is-busy' : 'loopy'} width={size} height={size} viewBox="0 0 64 64" aria-hidden="true" focusable="false">
      <path
        className="loopy__curl"
        d="M31 21C29 12 34 4 41 5c7 1 7 11 0 12-5 1-8-4-5-8"
        fill="none"
        stroke="#ff8a4c"
        strokeWidth="4"
        strokeLinecap="round"
      />
      <g className="loopy__body">
        <path d="M32 17c15 0 26 9 26 22S47 61 32 61 6 52 6 39s11-22 26-22Z" fill="#2e2a6b" />
        <path d="M13 32c3-7 10-11 19-11" fill="none" stroke="#6f68c9" strokeWidth="3" strokeLinecap="round" />
        <rect x="13" y="27" width="38" height="27" rx="13.5" fill="#fff6ea" />
        <g className="loopy__eyes" fill="#221f52">
          <ellipse cx="24.5" cy="38.5" rx="3.4" ry="4.4" />
          <ellipse cx="39.5" cy="38.5" rx="3.4" ry="4.4" />
          <circle cx="25.8" cy="36.8" r="1.3" fill="#fff" />
          <circle cx="40.8" cy="36.8" r="1.3" fill="#fff" />
        </g>
        <circle cx="18.8" cy="44.6" r="2.6" fill="#ffb59a" />
        <circle cx="45.2" cy="44.6" r="2.6" fill="#ffb59a" />
        <path d="M28.5 44.5c1 2.6 6 2.6 7 0" fill="none" stroke="#221f52" strokeWidth="2.2" strokeLinecap="round" />
      </g>
    </svg>
  );
}
