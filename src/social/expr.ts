/**
 * A small, safe expression language for behaviour rules: `0.2 + 0.6 * curiosity`,
 * `boldness > 0.6 and fear < 0.3`, `max(danger, loud) * (1 - patience)`.
 *
 * Numbers, named values, + - * /, comparisons (< > <= >= == !=, true is 1 and false 0), and / or /
 * not (also && || !), parentheses, and min(a, b), max(a, b), clamp(x, lo, hi), abs(x). No `eval`:
 * an expression is parsed once into a tree of closures, so it is safe to take from a text box,
 * a JSON file or an AI agent, and fast to run per person.
 *
 * Unknown names are reported when it's compiled, with the names that are allowed.
 */

export type Env = Readonly<Record<string, number>>;
export type Compiled = (env: Env) => number;

export class ExprError extends Error {}

const FUNCS: Record<string, { args: number; fn: (...a: number[]) => number }> = {
  min: { args: 2, fn: Math.min },
  max: { args: 2, fn: Math.max },
  clamp: { args: 3, fn: (x, lo, hi) => Math.min(hi, Math.max(lo, x)) },
  abs: { args: 1, fn: Math.abs },
};

type Tok = { t: 'num'; v: number } | { t: 'id'; v: string } | { t: 'op'; v: string };

function lex(src: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    const num = /^(\d+\.?\d*|\.\d+)/.exec(src.slice(i));
    if (num) {
      out.push({ t: 'num', v: Number(num[1]) });
      i += num[1]!.length;
      continue;
    }
    const id = /^[A-Za-z_][A-Za-z0-9_.]*/.exec(src.slice(i));
    if (id) {
      const w = id[0];
      if (w === 'and' || w === 'or' || w === 'not') out.push({ t: 'op', v: w });
      else if (w === 'true' || w === 'false') out.push({ t: 'num', v: w === 'true' ? 1 : 0 });
      else out.push({ t: 'id', v: w });
      i += w.length;
      continue;
    }
    const two = src.slice(i, i + 2);
    if (['<=', '>=', '==', '!=', '&&', '||'].includes(two)) {
      out.push({ t: 'op', v: two === '&&' ? 'and' : two === '||' ? 'or' : two });
      i += 2;
      continue;
    }
    if ('+-*/<>()!,'.includes(c)) {
      out.push({ t: 'op', v: c === '!' ? 'not' : c });
      i++;
      continue;
    }
    throw new ExprError(`unexpected '${c}' at ${i} in "${src}"`);
  }
  return out;
}

/**
 * Compiles `src`. `names` are the values it may use (anything else is an error naming them).
 * A number compiles to itself.
 */
export function compile(src: string | number, names: readonly string[]): Compiled {
  if (typeof src === 'number') return () => src;
  const toks = lex(String(src));
  let k = 0;
  const peek = () => toks[k];
  const isOp = (v: string) => peek()?.t === 'op' && peek()!.v === v;
  const expect = (v: string) => {
    if (!isOp(v)) throw new ExprError(`expected '${v}' in "${src}"`);
    k++;
  };
  const or = (): Compiled => {
    let a = and();
    while (isOp('or')) {
      k++;
      const l = a,
        r = and();
      a = (e) => (l(e) || r(e) ? 1 : 0);
    }
    return a;
  };
  const and = (): Compiled => {
    let a = not();
    while (isOp('and')) {
      k++;
      const l = a,
        r = not();
      a = (e) => (l(e) && r(e) ? 1 : 0);
    }
    return a;
  };
  const not = (): Compiled => {
    if (isOp('not')) {
      k++;
      const x = not();
      return (e) => (x(e) ? 0 : 1);
    }
    return cmp();
  };
  const cmp = (): Compiled => {
    const l = sum();
    const t = peek();
    if (t?.t === 'op' && ['<', '>', '<=', '>=', '==', '!='].includes(t.v)) {
      k++;
      const r = sum();
      switch (t.v) {
        case '<':
          return (e) => (l(e) < r(e) ? 1 : 0);
        case '>':
          return (e) => (l(e) > r(e) ? 1 : 0);
        case '<=':
          return (e) => (l(e) <= r(e) ? 1 : 0);
        case '>=':
          return (e) => (l(e) >= r(e) ? 1 : 0);
        case '==':
          return (e) => (Math.abs(l(e) - r(e)) < 1e-9 ? 1 : 0);
        default:
          return (e) => (Math.abs(l(e) - r(e)) >= 1e-9 ? 1 : 0);
      }
    }
    return l;
  };
  const sum = (): Compiled => {
    let a = prod();
    while (isOp('+') || isOp('-')) {
      const op = toks[k++]!.v;
      const l = a,
        r = prod();
      a = op === '+' ? (e) => l(e) + r(e) : (e) => l(e) - r(e);
    }
    return a;
  };
  const prod = (): Compiled => {
    let a = unary();
    while (isOp('*') || isOp('/')) {
      const op = toks[k++]!.v;
      const l = a,
        r = unary();
      a = op === '*' ? (e) => l(e) * r(e) : (e) => l(e) / (r(e) || 1e-9);
    }
    return a;
  };
  const unary = (): Compiled => {
    if (isOp('-')) {
      k++;
      const x = unary();
      return (e) => -x(e);
    }
    return atom();
  };
  const atom = (): Compiled => {
    const t = toks[k++];
    if (!t) throw new ExprError(`"${src}" ends too soon`);
    if (t.t === 'num') return () => t.v;
    if (t.t === 'op' && t.v === '(') {
      const x = or();
      expect(')');
      return x;
    }
    if (t.t === 'id') {
      const f = FUNCS[t.v];
      if (f && isOp('(')) {
        k++;
        const args: Compiled[] = [];
        if (!isOp(')')) {
          args.push(or());
          while (isOp(',')) {
            k++;
            args.push(or());
          }
        }
        expect(')');
        if (args.length !== f.args) throw new ExprError(`${t.v}() takes ${f.args} values in "${src}"`);
        return (e) => f.fn(...args.map((a) => a(e)));
      }
      if (!names.includes(t.v)) throw new ExprError(`unknown name '${t.v}' in "${src}" (known: ${names.join(', ')}; functions: ${Object.keys(FUNCS).join(', ')})`);
      const name = t.v;
      return (e) => e[name] ?? 0;
    }
    throw new ExprError(`unexpected '${t.v}' in "${src}"`);
  };
  const out = or();
  if (k < toks.length) throw new ExprError(`unexpected '${(toks[k] as { v: unknown }).v}' in "${src}"`);
  return out;
}
