// Only tagged fragments can contribute syntax. Plain values always bind.
export class Fragment {
  constructor(readonly strings: string[], readonly values: unknown[]) {}
  get sql(): string { return this.strings.join('?'); }
  get text(): string { return this.strings.reduce((s, part, i) => s + '$' + i + part); }
}

export function sql(parts: TemplateStringsArray, ...args: unknown[]): Fragment {
  const strings = [parts[0]!], values: unknown[] = [];
  for (const [i, arg] of args.entries()) {
    if (arg instanceof Fragment) {
      strings[strings.length - 1] += arg.strings[0]!;
      strings.push(...arg.strings.slice(1));
      values.push(...arg.values);
    } else {
      strings.push('');
      values.push(arg);
    }
    strings[strings.length - 1] += parts[i + 1]!;
  }
  return new Fragment(strings, values);
}

export function join(values: unknown[]): Fragment {
  if (!values.length) throw new Error('Empty SQL list');
  return values.map(value => sql`${value}`).reduce((a, b) => sql`${a},${b}`);
}
