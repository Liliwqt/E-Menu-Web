/**
 * Render the actual metric immediately. Counting through intermediate revenue or
 * stock values briefly shows numbers that are not the branch's recorded totals.
 * The existing import is retained for callers across the portal and presentation.
 */
export default function AnimatedNumber({ value, format }) {
  const numeric = Number(value) || 0;
  return <span className="num">{format ? format(numeric) : Math.round(numeric).toLocaleString()}</span>;
}
