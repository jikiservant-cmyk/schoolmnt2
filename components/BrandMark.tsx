/**
 * Na'jiki BrandMark — from najiki-finance2 src/components/app/brand-mark.tsx
 * CSS-only animation (nj-float, nj-orbit, nj-blink) so it renders on server with zero JS.
 */
type BrandMarkProps = { className?: string; animated?: boolean; title?: string };
export function BrandMark({ className, animated = false, title }: BrandMarkProps) {
  const classes = ['nj-mark', animated ? 'nj-mark--animated' : null, className].filter(Boolean).join(' ');
  return (
    <svg viewBox="0 0 100 100" fill="none" className={classes} xmlns="http://www.w3.org/2000/svg" role={title ? 'img' : undefined} aria-hidden={title ? undefined : true} aria-label={title}>
      <g className="nj-float">
        <g transform="rotate(-20 50 48)">
          <ellipse cx="50" cy="48" rx="42" ry="15" fill="none" stroke="#a8dd35" strokeWidth="2.6" />
          <ellipse className="nj-orbit-signal" cx="50" cy="48" rx="42" ry="15" fill="none" stroke="#e8ffa3" strokeWidth="2.6" strokeLinecap="round" />
        </g>
        <circle cx="50" cy="48" r="27" fill="#37aee6" />
        <circle cx="50" cy="48" r="27" fill="none" stroke="#1c86bd" strokeWidth="1.4" opacity="0.55" />
        <circle cx="17" cy="60" r="3.4" fill="#a8dd35" />
        <circle cx="84" cy="33" r="3.4" fill="#a8dd35" />
        <g className="nj-eyes">
          <circle cx="40" cy="49" r="10.5" fill="#ffffff" />
          <circle cx="60" cy="49" r="10.5" fill="#ffffff" />
          <circle cx="41.5" cy="50.5" r="5.6" fill="#0c2033" />
          <circle cx="61.5" cy="50.5" r="5.6" fill="#0c2033" />
          <circle cx="39.6" cy="47.5" r="2" fill="#ffffff" />
          <circle cx="59.6" cy="47.5" r="2" fill="#ffffff" />
        </g>
      </g>
    </svg>
  );
}
