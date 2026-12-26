/**
 * Badge — C25, the status chip.
 *
 * The variant names are now the semantic token names (ok/warn/bad/info/lilac)
 * instead of the four vocabularies the product had: Badge said `success`,
 * Button said `danger`, StatBand said `bad` and the data cells said `mint`.
 * One name per colour, everywhere, so `bg-ok-tint` and `variant="ok"` are the
 * same thing said one way.
 *
 * The hairline is the tone's own `*-hair` token rather than `border-ok/20`:
 * an alpha-modified status colour over a pale tint is a different line from
 * the same colour over the dark canvas, and the token keeps it one value.
 */
const VARIANTS = {
  neutral: 'bg-tile text-ink-3',
  accent: 'bg-acc-tint text-acc-ink border border-acc-hair',
  ok: 'bg-ok-tint text-ok-ink border border-ok-hair',
  warn: 'bg-warn-tint text-warn-ink border border-warn-hair',
  bad: 'bg-bad-tint text-bad-ink border border-bad-hair',
  info: 'bg-info-tint text-info-ink border border-info-hair',
  lilac: 'bg-lilac-tint text-lilac-ink border border-lilac-hair',
};

const DOTS = {
  neutral: 'bg-ink-4',
  accent: 'bg-acc',
  ok: 'bg-ok',
  warn: 'bg-warn',
  bad: 'bg-bad',
  info: 'bg-info',
  lilac: 'bg-lilac',
};

const SIZES = {
  sm: 'h-5 px-2 text-micro gap-1',
  md: 'h-6 px-2.5 gap-1.5',
};

export default function Badge({ children, variant = 'neutral', size = 'md', dot = false, className = '' }) {
  return (
    <span
      className={`inline-flex shrink-0 items-center whitespace-nowrap rounded-full font-semibold ${
        SIZES[size] || SIZES.md
      } ${VARIANTS[variant] || VARIANTS.neutral} ${className}`}
    >
      {dot && (
        <span
          className={`h-1.5 w-1.5 shrink-0 rounded-full ${DOTS[variant] || DOTS.neutral}`}
          aria-hidden="true"
        />
      )}
      <span className="min-w-0 truncate">{children}</span>
    </span>
  );
}
