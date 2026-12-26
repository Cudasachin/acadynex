'use strict';
/**
 * _type2.cjs — a Type 2 charstring interpreter.
 *
 * The operator semantics are transcribed from fontTools'
 * `fontTools/misc/psCharStrings.py` (the reference implementation):
 *
 *   countHints        hintCount += len(args) // 2
 *   popallWidth       the width lives in the first stack-clearing operator
 *   hcurveto          dxa dxb dyb dyc [dxc]  -> rCurveTo((dxa,0),(dxb,dyb),(dxc,dyc))
 *   vcurveto          dya dxb dyb dxc [dyc]  -> rCurveTo((0,dya),(dxb,dyb),(dxc,dyc))
 *   hvcurveto         alternate hcurveto / vcurveto
 *   vhcurveto         alternate vcurveto / hcurveto
 *   hhcurveto         [dy1] then {dxa dxb dyb dxc}* -> rCurveTo((dxa,dy1),(dxb,dyb),(dxc,0))
 *   vvcurveto         [dx1] then {dya dxb dyb dyc}* -> rCurveTo((dx1,dya),(dxb,dyb),(0,dyc))
 *   hlineto/vlineto   alternate the primary axis, starting with it
 *   rcurveline        {dxb dyb dxc dyc dxd dyd}* then a final line
 *   rlinecurve        lines, then one curve
 *
 * Getting these exactly right matters: the first implementation of this file
 * got the long forms of hvcurveto/vhcurveto wrong, and the result was a
 * wordmark whose curves bore no resemblance to the supplied artwork.
 */

/**
 * @param {Buffer} cs           the charstring program
 * @param {object} font         { localSubrs, gsubr, priv }
 * @param {(d:string)=>void} [onContour]
 * @returns {{path:string, advance:number|null}}
 */
function interpret(cs, font) {
  const gsubBias = bias(font.gsubr.count);
  const lsubBias = bias(font.localSubrs.count);
  const defaultWidthX = font.priv.defaultWidthX !== undefined ? font.priv.defaultWidthX : 0;
  const nominalWidthX = font.priv.nominalWidthX !== undefined ? font.priv.nominalWidthX : 0;

  const stack = [];
  let x = 0;
  let y = 0;
  let hintCount = 0;
  let maskBytes = 0;
  let gotWidth = false;
  let width = null;
  let open = false;
  let trans = [];
  const out = [];

  const round = (v) => Math.round(v * 100) / 100;

  const moveTo = () => {
    if (open) { out.push(trans.join(' ')); trans = []; }
    trans.push(`M${round(x)} ${round(y)}`);
    open = true;
  };
  const lineTo = () => trans.push(`L${round(x)} ${round(y)}`);
  const curveTo = (p1, p2, p3) => {
    // rCurveTo: each control point is relative to the previous one.
    const c1x = x + p1[0]; const c1y = y + p1[1];
    const c2x = c1x + p2[0]; const c2y = c1y + p2[1];
    const c3x = c2x + p3[0]; const c3y = c2y + p3[1];
    trans.push(`C${round(c1x)} ${round(c1y)} ${round(c2x)} ${round(c2y)} ${round(c3x)} ${round(c3y)}`);
    x = c3x; y = c3y;
  };
  const rMoveTo = (dx, dy) => { x += dx; y += dy; moveTo(); };
  const rLineTo = (dx, dy) => { x += dx; y += dy; lineTo(); };

  /**
   * fontTools.popallWidth(evenOdd): the width may be carried by the FIRST
   * stack-clearing operator, and only that one.
   *   evenOdd=0 (rmoveto, stems): the width is present iff len(args) is odd
   *   evenOdd=1 (hmoveto, vmoveto): the width is present iff len(args) is even
   */
  function popallWidth(evenOdd = 0) {
    const args = stack.slice();
    stack.length = 0;
    if (!gotWidth) {
      if (evenOdd ^ (args.length % 2)) {
        width = nominalWidthX + args[0];
        args.shift();
      } else {
        width = defaultWidthX;
      }
      gotWidth = true;
    }
    return args;
  }

  function countHints() {
    const args = popallWidth(0);
    hintCount += Math.floor(args.length / 2);
  }

  function hcurveto(args) {
    const [dxa, dxb, dyb, dyc] = args;
    let rest = args.slice(4);
    let dxc = 0;
    if (rest.length === 1) { dxc = rest[0]; rest = []; }
    curveTo([dxa, 0], [dxb, dyb], [dxc, dyc]);
    return rest;
  }

  function vcurveto(args) {
    const [dya, dxb, dyb, dxc] = args;
    let rest = args.slice(4);
    let dyc = 0;
    if (rest.length === 1) { dyc = rest[0]; rest = []; }
    curveTo([0, dya], [dxb, dyb], [dxc, dyc]);
    return rest;
  }

  function execute(code, depth) {
    if (depth > 10) throw new Error('subroutine recursion too deep');
    let i = 0;
    while (i < code.length) {
      const b = code[i];

      // ── operand ────────────────────────────────────────────────────────
      if (b >= 32 || b === 28) {
        let v;
        if (b === 28) { v = code.readInt16BE(i + 1); i += 3; }
        else if (b <= 246) { v = b - 139; i += 1; }
        else if (b <= 250) { v = (b - 247) * 256 + code[i + 1] + 108; i += 2; }
        else if (b <= 254) { v = -(b - 251) * 256 - code[i + 1] - 108; i += 2; }
        else { v = code.readInt32BE(i + 1) / 65536; i += 5; }
        stack.push(v);
        continue;
      }

      i += 1;
      switch (b) {
        // ── hints ─────────────────────────────────────────────────────────
        case 1: case 3: case 18: case 23: countHints(); break;
        case 19: case 20: {
          if (!maskBytes) { countHints(); maskBytes = Math.ceil(hintCount / 8); }
          i += maskBytes;
          break;
        }

        // ── moves ─────────────────────────────────────────────────────────
        case 21: { // rmoveto
          const args = popallWidth(0);
          rMoveTo(args[0], args[1]);
          break;
        }
        case 22: { // hmoveto
          const args = popallWidth(1);
          rMoveTo(args[0], 0);
          break;
        }
        case 4: { // vmoveto
          const args = popallWidth(1);
          rMoveTo(0, args[0]);
          break;
        }

        // ── lines ─────────────────────────────────────────────────────────
        case 5: { // rlineto
          const args = popallWidth(0);
          for (let k = 0; k + 1 < args.length; k += 2) rLineTo(args[k], args[k + 1]);
          break;
        }
        case 6: { // hlineto
          const args = popallWidth(0);
          let horizontal = true;
          for (const a of args) {
            if (horizontal) rLineTo(a, 0); else rLineTo(0, a);
            horizontal = !horizontal;
          }
          break;
        }
        case 7: { // vlineto
          const args = popallWidth(0);
          let horizontal = false;
          for (const a of args) {
            if (horizontal) rLineTo(a, 0); else rLineTo(0, a);
            horizontal = !horizontal;
          }
          break;
        }

        // ── curves ────────────────────────────────────────────────────────
        case 8: { // rrcurveto
          const args = popallWidth(0);
          for (let k = 0; k + 5 < args.length; k += 6) {
            curveTo(
              [args[k], args[k + 1]],
              [args[k + 2], args[k + 3]],
              [args[k + 4], args[k + 5]]
            );
          }
          break;
        }
        case 24: { // rcurveline
          // fontTools: for i in range(0, len(args)-2, 6): rCurveTo(args[i:i+6])
          // then a final rLineTo(args[-2:]).
          const args = popall();
          for (let k = 0; k + 5 < args.length - 2; k += 6) {
            curveTo(
              [args[k], args[k + 1]],
              [args[k + 2], args[k + 3]],
              [args[k + 4], args[k + 5]]
            );
          }
          const last = args.slice(-2);
          rLineTo(last[0], last[1]);
          break;
        }
        case 25: { // rlinecurve
          // fontTools: lines from args[:-6], then one curve from args[-6:].
          const args = popall();
          const lineArgs = args.slice(0, args.length - 6);
          for (let k = 0; k + 1 < lineArgs.length; k += 2) rLineTo(lineArgs[k], lineArgs[k + 1]);
          const c = args.slice(-6);
          curveTo([c[0], c[1]], [c[2], c[3]], [c[4], c[5]]);
          break;
        }
        case 26: { // vvcurveto
          const args = popallWidth(0);
          let a = args.slice();
          let dx1 = 0;
          if (a.length % 2) { dx1 = a[0]; a = a.slice(1); }
          for (let k = 0; k + 3 < a.length; k += 4) {
            curveTo([dx1, a[k]], [a[k + 1], a[k + 2]], [0, a[k + 3]]);
            dx1 = 0;
          }
          break;
        }
        case 27: { // hhcurveto
          const args = popallWidth(0);
          let a = args.slice();
          let dy1 = 0;
          if (a.length % 2) { dy1 = a[0]; a = a.slice(1); }
          for (let k = 0; k + 3 < a.length; k += 4) {
            curveTo([a[k], dy1], [a[k + 1], a[k + 2]], [a[k + 3], 0]);
            dy1 = 0;
          }
          break;
        }
        case 30: { // vhcurveto
          let args = popallWidth(0);
          while (args.length) {
            args = vcurveto(args);
            if (args.length) args = hcurveto(args);
          }
          break;
        }
        case 31: { // hvcurveto
          let args = popallWidth(0);
          while (args.length) {
            args = hcurveto(args);
            if (args.length) args = vcurveto(args);
          }
          break;
        }

        // ── subroutine calls ───────────────────────────────────────────────
        case 10: { // callsubr
          const n = stack.pop();
          const sub = font.localSubrs.items[n + lsubBias];
          if (sub) execute(sub, depth + 1);
          break;
        }
        case 29: { // callgsubr
          const n = stack.pop();
          const sub = font.gsubr.items[n + gsubBias];
          if (sub) execute(sub, depth + 1);
          break;
        }
        case 11: return; // return

        // ── end ───────────────────────────────────────────────────────────
        case 14: { // endchar
          popallWidth(0);
          if (open) { out.push(trans.join(' ')); trans = []; open = false; }
          return;
        }

        // ── escape operators ───────────────────────────────────────────────
        case 12: {
          const b2 = code[i]; i += 1;
          switch (b2) {
            case 35: { // flex
              const s = popallWidth(0);
              curveTo([s[0], s[1]], [s[2], s[3]], [s[4], s[5]]);
              curveTo([s[6], s[7]], [s[8], s[9]], [s[10], s[11]]);
              break;
            }
            case 34: { // hflex
              const s = popallWidth(0);
              const [dx1, dx2, dy2, dx3, dx4, dx5, dx6] = s;
              curveTo([dx1, 0], [dx2, dy2], [dx3, 0]);
              curveTo([dx4, 0], [dx5, -dy2], [dx6, 0]);
              break;
            }
            case 36: { // hflex1
              const s = popallWidth(0);
              const [dx1, dy1, dx2, dy2, dx3, dx4, dx5, dy5, dx6] = s;
              curveTo([dx1, dy1], [dx2, dy2], [dx3, 0]);
              curveTo([dx4, 0], [dx5, dy5], [dx6, -(dy1 + dy2 + dy5)]);
              break;
            }
            case 37: { // flex1
              const s = popallWidth(0);
              const [dx1, dy1, dx2, dy2, dx3, dy3, dx4, dy4, dx5, dy5, d6] = s;
              const dx = dx1 + dx2 + dx3 + dx4 + dx5;
              const dy = dy1 + dy2 + dy3 + dy4 + dy5;
              let dx6; let dy6;
              if (Math.abs(dx) > Math.abs(dy)) { dx6 = d6; dy6 = -dy; }
              else { dx6 = -dx; dy6 = d6; }
              curveTo([dx1, dy1], [dx2, dy2], [dx3, dy3]);
              curveTo([dx4, dy4], [dx5, dy5], [dx6, dy6]);
              break;
            }
            default:
              stack.length = 0;
          }
          break;
        }
        default:
          stack.length = 0;
      }
    }
  }

  execute(cs, 0);
  if (open) out.push(trans.join(' '));

  return { path: out.join(' '), advance: width };
}

function bias(count) {
  if (count < 1240) return 107;
  if (count < 33900) return 1131;
  return 32768;
}

module.exports = { interpret, bias };
