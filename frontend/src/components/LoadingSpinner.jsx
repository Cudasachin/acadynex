/**
 * LoadingSpinner — the wait, announced.
 *
 * It used to be a bare spinning ring with no live region, so a screen reader
 * said nothing when a page began or finished loading, and `py-12` gave back a
 * different height than the content it stood in for — the whole page jumped
 * when the data landed. `minHeight` lets a caller hold the space the settled
 * content will need; pass the height of what it replaces.
 */
import AcadynexLoader from './AcadynexLoader';

export default function LoadingSpinner({
  message = 'Loading...',
  minHeight,
  className = '',
}) {
  return (
    <div
      className={`grid min-h-24 w-full place-items-center py-12 ${className}`.trim()}
      style={minHeight ? { minHeight } : undefined}
    >
      <AcadynexLoader size="sm" label={message} />
    </div>
  );
}
