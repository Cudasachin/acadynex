import useReveal from '../../hooks/useReveal';

/**
 * Reveal — a wrapper that fades its content up as it enters the viewport.
 *
 * The delay staggers siblings so a group of items arrives in sequence
 * rather than all at once. Keep the stagger small (40–120ms apart): the
 * motion should read as polish, never as an animation the visitor waits for.
 */
export default function Reveal({
  as: Tag = 'div',
  delay = 0,
  variant = 'up',
  className = '',
  children,
  ...rest
}) {
  const ref = useReveal();

  return (
    <Tag
      ref={ref}
      data-reveal={variant === 'up' ? '' : variant}
      style={delay ? { transitionDelay: `${delay}ms` } : undefined}
      className={className}
      {...rest}
    >
      {children}
    </Tag>
  );
}
