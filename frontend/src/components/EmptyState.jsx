/**
 * EmptyState — C48: icon tile 48 (acc-tint) + title 16/600 + helper 13 ink-3
 * + optional action. Center pad 48. Use inside a settled card/panel.
 */
export default function EmptyState({ icon: Icon, title, helper, description, action, className = '' }) {
  const subText = helper || description;
  return (
    <div className={`px-6 py-12 text-center ${className}`.trim()}>
      {Icon && (
        <span className="mx-auto mb-3 grid h-12 w-12 place-items-center rounded-tile bg-acc-tint text-acc">
          <Icon className="h-6 w-6" aria-hidden="true" />
        </span>
      )}
      {title && <h3 className="text-h5 font-semibold text-ink">{title}</h3>}
      {subText && <p className="text-label-sm text-ink-3 mt-1 max-w-md mx-auto leading-relaxed">{subText}</p>}
      {action && <div className="mt-4 flex items-center justify-center gap-2">{action}</div>}
    </div>
  );
}
