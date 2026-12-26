import { useRef } from 'react';

/**
 * Surface — a card that earns its separation from DEPTH rather than from a
 * border.
 *
 * `spotlight` adds a pointer-tracked radial highlight (CSS variables, no React
 * re-render) for the interactive marketing cards.
 */
export default function Surface({
  as: Tag = 'div',
  interactive = false,
  spotlight = false,
  variant = '',
  className = '',
  children,
  ...rest
}) {
  const ref = useRef(null);
  const variantClass = variant === 'lg' ? 'surface-lg' : '';
  const interactiveClass = interactive
    ? 'transition-all duration-300 ease-soft hover:shadow-e-pill'
    : '';

  const onMouseMove = spotlight
    ? (event) => {
        const el = ref.current;
        if (!el) return;
        const rect = el.getBoundingClientRect();
        el.style.setProperty('--mx', `${((event.clientX - rect.left) / rect.width) * 100}%`);
        el.style.setProperty('--my', `${((event.clientY - rect.top) / rect.height) * 100}%`);
      }
    : undefined;

  return (
    <Tag
      {...rest}
      ref={ref}
      onMouseMove={onMouseMove}
      className={`surface ${variantClass} ${spotlight ? 'spotlight-card' : ''} ${interactiveClass} ${className}`.trim()}
    >
      {children}
    </Tag>
  );
}
