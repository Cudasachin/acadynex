import {
  GraduationCap,
  Languages,
  Calculator,
  Code2,
  Briefcase,
  FlaskConical,
  Palette,
  BookOpen,
} from 'lucide-react';

/**
 * A restrained icon family for the programme directory. Database programmes
 * carry emoji or initials; this renders one consistent line-icon voice
 * instead, chosen from the programme name. Image icons are kept small and
 * quiet so a row never turns into a tile.
 */
const RULES = [
  [/langu|english|german|french|spanish|japanese|ielts|toefl/i, Languages],
  [/math|quant|aptitude|reason/i, Calculator],
  [/code|coding|program|python|java|web|data/i, Code2],
  [/commerce|account|financ|bank|business|management/i, Briefcase],
  [/scien|physic|chem|bio|neet|jee|medical/i, FlaskConical],
  [/design|art|humanit|creative/i, Palette],
  [/exam|competitive|upsc|gate|cat\b/i, GraduationCap],
  [/book|course|foundation|olymp/i, BookOpen],
];

export default function ProgramIcon({ title = '', icon, size = 20, className = 'text-ink-4' }) {
  if (icon && (icon.startsWith('http') || icon.startsWith('/') || icon.includes('.'))) {
    return (
      <img
        src={icon}
        alt=""
        aria-hidden="true"
        width={size}
        height={size}
        className={`shrink-0 rounded-[5px] object-contain ${className}`}
      />
    );
  }

  const rule = RULES.find(([pattern]) => pattern.test(title));
  const Icon = rule ? rule[1] : GraduationCap;

  return <Icon width={size} height={size} strokeWidth={1.6} className={`shrink-0 ${className}`} aria-hidden="true" />;
}
