/**
 * QuestionSheetParser.js — the plain-text coaching sheet parser, kept out of
 * the component so it can be imported, unit-tested and reasoned about on its
 * own.
 *
 * What it reads is what an Indian coaching institute actually has in its Word
 * files:
 *
 *   Q7. The dimensional formula of Planck's constant is
 *   (a) [ML^2T^-1]   (b) [ML^2T^-2]
 *   (c) [M^2LT^-1]   (d) [MLT^-1]
 *   Ans: (a)
 *   Sol: h = E x t = ML^2T^-2 x T
 *   Marks: 4  Neg: 1
 *   Chapter: Units and Dimensions
 *
 * Rules, in order, and why:
 *   * A numbered stem (`Q7.` or `7.`) starts a new question, whether or not the
 *     sheet has blank lines — most Word exports have none. With no numbered
 *     stems at all, blank lines separate questions.
 *   * Options are `(a)`/`a)`/`a.`/`A:` and may sit several to a line.
 *   * `Ans:` / `Answer:` / `Key:` with more than one letter becomes a
 *     multi-correct question; `Ans: 2` counts options from one.
 *   * A `*` (or ✓/x) before an option marks the key for sheets that do it that
 *     way instead of writing Ans.
 *   * `Sol:`/`Solution:`/`Explanation:`/`Hint:` is the explanation and may wrap
 *     onto following lines. `Marks:`/`Neg:`/`Chapter:`/`Topic:`/`Subject:`/
 *     `Difficulty:` are read where present.
 *   * Anything that cannot be resolved is returned as a problem with its number
 *     and is NOT included in the importable list — the server validates again,
 *     so a bad paste never lands a half-built paper.
 *
 * A JSON array pasted instead is accepted as-is, for sheets exported from other
 * tools.
 */

const LETTERS = 'abcdefgh';

function optionToken(line) {
  const m = line.match(/^\s*\(?\s*([a-hA-H])\s*[).:-]\s*(.+)$/);
  return m ? { letter: m[1].toLowerCase(), text: m[2].trim() } : null;
}

function starOption(line) {
  const m = line.match(/^\s*[*✓xX]\s*\(?\s*([a-hA-H])\s*[).:-]?\s*(.*)$/);
  return m ? { letter: m[1].toLowerCase(), text: m[2].trim() } : null;
}

/**
 * "(a) volt   (b) ampere   (c) ohm" is one line in most sheets. Split it only
 * when two or more bracketed letters appear, so a sentence that merely starts
 * with "a." is never mistaken for an option.
 */
function splitInlineOptions(line) {
  const marks = [...line.matchAll(/\(\s*[a-hA-H]\s*[).]/g)];
  if (marks.length < 2) return null;
  const out = [];
  marks.forEach((m, i) => {
    const end = i + 1 < marks.length ? marks[i + 1].index : line.length;
    const part = line.slice(m.index, end).trim();
    if (part) out.push(part);
  });
  return out;
}

function answerLetters(value) {
  const found = [];
  const up = value.toUpperCase();
  const re = /\b([A-H])\b/g;
  let m;
  while ((m = re.exec(up)) !== null) {
    if (!found.includes(m[1].toLowerCase())) found.push(m[1].toLowerCase());
  }
  return found;
}

function parseBlock(block, number) {
  const lines = block.split(/\r?\n/);
  const errors = [];
  const stem = [];
  const options = [];
  let correct = null;
  let explanation = null;
  let marks = null;
  let negative = null;
  let chapter = null;
  let subject = null;
  let difficulty = null;
  const starred = [];
  let inExplanation = false;

  const pushOption = (letter, text) => {
    const index = LETTERS.indexOf(letter);
    if (index < 0) { errors.push(`Q${number}: option letter out of range`); return; }
    while (options.length < index) options.push({ text: '' });
    if (options.length === index) options.push({ text });
    else options[index] = { text };
  };

  const handleOptionLine = (line) => {
    const st = starOption(line);
    if (st && st.text) {
      pushOption(st.letter, st.text);
      starred.push(st.letter);
      return true;
    }
    const opt = optionToken(line);
    if (opt) {
      pushOption(opt.letter, opt.text);
      return true;
    }
    return false;
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    const ans = line.match(/^(?:ans(?:wer)?|correct\s+answer|key)\s*[:=-]?\s*(.*)$/i);
    if (ans && ans[1]) {
      const value = ans[1].trim();
      if (/^\d+$/.test(value)) {
        // "Ans: 2" on a sheet that numbers its options
        correct = [LETTERS[Math.min(LETTERS.length - 1, Math.max(0, parseInt(value, 10) - 1))]];
      } else {
        correct = answerLetters(value);
      }
      inExplanation = false;
      continue;
    }
    const sol = line.match(/^(?:sol(?:ution)?|exp(?:lan)?ation|hint)\s*[:=-]?\s*(.*)$/i);
    if (sol) {
      explanation = (explanation ? `${explanation} ` : '') + sol[1].trim();
      inExplanation = !sol[1].trim();
      continue;
    }
    if (inExplanation && !optionToken(line) && !/^(?:q(?:uestion)?\s*\d+|\d+[.)])\b/i.test(line)) {
      explanation = `${explanation} ${line}`.trim();
      continue;
    }
    const mk = line.match(/^marks?\s*[:=-]?\s*(\d+(?:\.\d+)?)/i);
    if (mk) { marks = Number(mk[1]); continue; }
    const ng = line.match(/^neg(?:ative)?(?:\s+marks?)?\s*[:=-]?\s*(\d+(?:\.\d+)?)/i);
    if (ng) { negative = Number(ng[1]); continue; }
    const ch = line.match(/^(?:chapter|topic)\s*[:=-]\s*(.+)$/i);
    if (ch) { chapter = ch[1].trim(); continue; }
    const sb = line.match(/^subject\s*[:=-]\s*(.+)$/i);
    if (sb) { subject = sb[1].trim(); continue; }
    const df = line.match(/^diff(?:iculty)?\s*[:=-]\s*(easy|medium|hard)/i);
    if (df) { difficulty = df[1].toLowerCase(); continue; }

    const inline = splitInlineOptions(line);
    if (inline) {
      inline.forEach(handleOptionLine);
      inExplanation = false;
      continue;
    }
    if (handleOptionLine(line)) {
      inExplanation = false;
      continue;
    }
    if (!options.length && !explanation) {
      stem.push(line.replace(/^(?:q(?:uestion)?\s*)?\d+\s*[).:-]\s*/i, ''));
    }
  }

  const question_text = stem.join(' ').trim();
  const filled = options.filter((o) => o.text);

  if (!question_text) errors.push(`Q${number}: no question text found`);
  if (filled.length < 2) errors.push(`Q${number}: needs at least two options (a)…(d)`);

  let correct_options = [];
  if (correct && correct.length) {
    correct.forEach((letter) => {
      const idx = LETTERS.indexOf(letter);
      if (idx >= 0 && options[idx] && options[idx].text) correct_options.push(idx);
    });
  } else if (starred.length) {
    starred.forEach((letter) => {
      const idx = LETTERS.indexOf(letter);
      if (idx >= 0 && options[idx] && options[idx].text) correct_options.push(idx);
    });
  } else {
    errors.push(`Q${number}: no answer key (write “Ans: (a)” or put * before the right option)`);
  }
  correct_options = [...new Set(correct_options)]
    .filter((i) => i < filled.length)
    .sort((a, b) => a - b);

  return {
    number,
    errors,
    question: {
      question_text,
      options: filled,
      correct_options,
      answer_type: correct_options.length > 1 ? 'multiple' : 'single',
      explanation_text: explanation || '',
      marks: Number.isFinite(marks) ? marks : 4,
      negative_marks: Number.isFinite(negative) ? negative : 1,
      chapter: chapter || '',
      subject: subject || '',
      difficulty: difficulty || 'medium',
      status: 'published',
    },
  };
}

/** Pure: no React, no network, no side effects. */
export function parseCoachingSheet(text) {
  const raw = String(text || '').replace(/\t/g, '  ').trim();
  if (!raw) return { questions: [], problems: [], json: false };

  if (raw.startsWith('[') || raw.startsWith('{')) {
    try {
      const parsed = JSON.parse(raw);
      const arr = Array.isArray(parsed) ? parsed : (parsed.questions || []);
      return { questions: arr.map((q, i) => ({ number: i + 1, errors: [], question: q })), problems: [], json: true };
    } catch {
      return { questions: [], problems: ['That looks like JSON but it does not parse'], json: true };
    }
  }

  // A stem may be written "Q7. Text", "7. Text" or "7.Text". The separator does
  // not have to be followed by a space, but it must not be followed by a digit:
  // that one requirement is what stops "3.14 is the value of pi" being read as
  // the start of a new question.
  const STEM_SPLIT = /\n(?=(?:q(?:uestion)?\s*)?\d{1,3}\s*[).:-][ \t]*(?!\d)\S)/i;
  let blocks = raw.split(STEM_SPLIT).map((b) => b.trim()).filter(Boolean);
  if (blocks.length < 2) {
    // Unnumbered sheet: fall back to blank-line separation.
    blocks = raw.split(/\n\s*\n+/).map((b) => b.trim()).filter(Boolean);
  }
  if (!blocks.length) blocks = [raw];

  const parsed = blocks.map((b, i) => parseBlock(b, i + 1));
  const problems = parsed.flatMap((p) => p.errors);
  const questions = parsed.filter(
    (p) => !p.errors.length && p.question.question_text && p.question.correct_options.length
  );
  return { questions, problems, json: false };
}
