/** One unbroken line, like the loop in the logo: its inner end is the smile. It winds itself up again while thinking. */
export function Loopy({ size = 24, busy = false }: { size?: number; busy?: boolean }) {
  return (
    <svg
      className={busy ? 'loopy is-busy' : 'loopy'}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path
        className="loopy__line"
        pathLength="100"
        d="M7.8 14.2c.9 1.7 2.3 2.5 4 2.5 2.7 0 4.7-2.1 4.7-5.2 0-3.7-2.7-6.2-6.3-6.2-4 0-7 3.2-7 7.4 0 5 3.7 8.5 8.7 8.5 5.2 0 8.9-3.8 8.9-9.3 0-3.9-1.6-7-4.3-9.1"
      />
      <path className="loopy__eyes" strokeWidth="1.8" d="M8.2 9.75v1.9M12.2 9.75v1.9" />
    </svg>
  );
}
