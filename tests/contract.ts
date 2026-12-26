import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import type { Entry } from '../src/core/entry.ts';
import type { Schema } from '../src/core/ops.ts';
import { testHost } from './helpers.ts';

/** What a host offers to the plugins and pages written for it. Operation results are not part of it yet. */
export interface Contract {
  /** Exported names per module; a name that is only a type starts with `type `. */
  exports: Record<string, string[]>;
  /** Members of the registration interfaces, and of each service. */
  members: Record<string, string[]>;
  /** How each operation is called. Descriptions are left out. */
  ops: Record<string, { http?: readonly string[]; input: Schema }>;
}
export interface ReleasedContract extends Contract { release: string }

const root = fileURLToPath(new URL('../', import.meta.url));
export const baselineFile = fileURLToPath(new URL('./fixtures/contract-baseline.json', import.meta.url));
/** Intended breaks since that release, each with its reason. */
export const breaksFile = fileURLToPath(new URL('./fixtures/contract-breaks.json', import.meta.url));
export const packageVersion = (): string => JSON.parse(readFileSync(root + 'package.json', 'utf8')).version;

const MODULES = { 'hostlet/sdk': 'src/sdk/index.ts', 'hostlet/adapter-kit': 'packages/adapter-kit/src/index.ts' };
const REGISTRATION = ['Ctx', 'Events', 'Capabilities', 'Phase'];

async function declared(): Promise<Pick<Contract, 'exports' | 'members'>> {
  const { config } = ts.readConfigFile(root + 'tsconfig.json', (path) => ts.sys.readFile(path));
  const { options } = ts.parseJsonConfigFileContent(config, ts.sys, root);
  const program = ts.createProgram(Object.values(MODULES).map((path) => root + path), options);
  const checker = program.getTypeChecker();
  const exported = (path: string) => checker.getExportsOfModule(checker.getSymbolAtLocation(program.getSourceFile(root + path)!)!);
  const target = (symbol: ts.Symbol) => symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
  const names = (type: ts.Type) => checker.getPropertiesOfType(type)
    .filter((one) => !one.declarations?.some((part) => ts.getCombinedModifierFlags(part) & (ts.ModifierFlags.Private | ts.ModifierFlags.Protected)))
    .map((one) => one.name).filter((name) => !/^(_|#)/.test(name)).sort();
  const sdk = new Map(exported(MODULES['hostlet/sdk']).map((symbol) => [symbol.name, target(symbol)]));
  const typeOf = (name: string) => {
    const symbol = sdk.get(name)!;
    return symbol.flags & (ts.SymbolFlags.Class | ts.SymbolFlags.Interface) ? checker.getDeclaredTypeOfSymbol(symbol) : checker.getTypeOfSymbol(symbol);
  };
  const services = checker.getPropertiesOfType(typeOf('Services'))
    .map((service): [string, string[]] => [`service ${service.name}`, names(checker.getTypeOfSymbol(service))]);
  const exports: Contract['exports'] = {};
  for (const [name, path] of Object.entries(MODULES)) {
    const values = await import(name) as object;
    exports[name] = exported(path).map((symbol) => (Object.hasOwn(values, symbol.name) ? '' : 'type ') + symbol.name).sort();
  }
  return {
    exports,
    members: Object.fromEntries([...REGISTRATION.map((name): [string, string[]] => [name, names(typeOf(name))]), ...services]
      .sort(([a], [b]) => a < b ? -1 : 1)),
  };
}

const withoutText = (schema: Schema): Schema => {
  const { description: _, title: __, properties, items, additionalProperties, anyOf, ...rest } = schema as Schema & { title?: string };
  return {
    ...rest,
    ...(properties ? { properties: Object.fromEntries(Object.entries(properties).map(([name, one]) => [name, withoutText(one)])) } : {}),
    ...(items ? { items: withoutText(items) } : {}),
    ...(additionalProperties === undefined ? {} : { additionalProperties: typeof additionalProperties === 'object' ? withoutText(additionalProperties) : additionalProperties }),
    ...(anyOf ? { anyOf: anyOf.map(withoutText) } : {}),
  };
};

/** The contract of the code in this checkout. */
export async function currentContract(): Promise<Contract> {
  let entry!: Entry;
  const t = await testHost(undefined, [{ name: 'contract-probe', start(ctx) { entry = ctx.get('entry'); } }]);
  try {
    const ops = entry.ops().ops.map(({ name, http, input }) => [name, { ...(http ? { http } : {}), input: withoutText(input) }] as const);
    return { ...await declared(), ops: Object.fromEntries(ops.sort(([a], [b]) => a < b ? -1 : 1)) };
  } finally {
    await t.close();
  }
}

const list = <T>(value: T | readonly T[] | undefined): readonly T[] => value === undefined ? [] : Array.isArray(value) ? value : [value as T];
const LOWER = ['minimum', 'minItems', 'minLength'], UPPER = ['maximum', 'maxItems', 'maxLength'];
const COMPARED = ['description', 'title', 'type', 'enum', 'properties', 'required', 'items', 'additionalProperties', 'anyOf', ...LOWER, ...UPPER];

/** What `now` no longer accepts of what `was` accepted. A keyword not compared here counts as a break whenever it changes. */
export function inputBreaks(was: Schema, now: Schema, at = ''): string[] {
  const here = at || 'input';
  const field = (name: string) => at ? `${at}.${name}` : name;
  const breaks: string[] = [];
  const types = list(now.type);
  if (types.length && (!was.type || list(was.type).some((type) => !types.includes(type) && !(type === 'integer' && types.includes('number'))))) breaks.push(`${here} type narrowed`);
  if (now.enum && (!was.enum || was.enum.some((value) => !now.enum!.includes(value)))) breaks.push(`${here} values narrowed`);
  for (const [name, one] of Object.entries(was.properties ?? {})) {
    const next = now.properties?.[name];
    breaks.push(...next ? inputBreaks(one, next, field(name)) : [`${field(name)} removed`]);
  }
  for (const name of now.required ?? []) if (!was.required?.includes(name)) breaks.push(`${field(name)} now required`);
  if (now.items) breaks.push(...was.items ? inputBreaks(was.items, now.items, `${at}[]`) : [`${here} items narrowed`]);
  const others = was.additionalProperties ?? true, rest = now.additionalProperties ?? true;
  if (typeof others === 'object' && typeof rest === 'object') breaks.push(...inputBreaks(others, rest, field('*')));
  else if (others !== false && rest !== true) breaks.push(`${here} other fields narrowed`);
  if (now.anyOf && (!was.anyOf || was.anyOf.some((one) => now.anyOf!.every((next) => inputBreaks(one, next).length)))) breaks.push(`${here} alternatives narrowed`);
  const before = was as Record<string, unknown>, after = now as Record<string, unknown>;
  for (const key of LOWER) if (Number(after[key] ?? -Infinity) > Number(before[key] ?? -Infinity)) breaks.push(`${here} ${key} raised`);
  for (const key of UPPER) if (Number(after[key] ?? Infinity) < Number(before[key] ?? Infinity)) breaks.push(`${here} ${key} lowered`);
  for (const key of new Set([...Object.keys(was), ...Object.keys(now)])) {
    if (!COMPARED.includes(key) && JSON.stringify(before[key]) !== JSON.stringify(after[key])) breaks.push(`${here} ${key} changed`);
  }
  return breaks;
}

/** Everything a plugin or page written for `was` can no longer rely on in `now`. */
export function contractBreaks(was: Contract, now: Contract): string[] {
  const breaks: string[] = [];
  for (const [module, names] of Object.entries(was.exports)) {
    for (const name of names) if (!now.exports[module]?.includes(name) && !(name.startsWith('type ') && now.exports[module]?.includes(name.slice(5)))) breaks.push(`${module}: ${name} removed`);
  }
  for (const [owner, names] of Object.entries(was.members)) {
    if (!now.members[owner]) breaks.push(`${owner} removed`);
    else for (const name of names) if (!now.members[owner].includes(name)) breaks.push(`${owner}: ${name} removed`);
  }
  for (const [name, op] of Object.entries(was.ops)) {
    const next = now.ops[name];
    if (!next) { breaks.push(`${name} removed`); continue; }
    if (op.http && op.http.join(' ') !== next.http?.join(' ')) breaks.push(`${name}: http changed`);
    breaks.push(...inputBreaks(op.input, next.input).map((one) => `${name}: ${one}`));
  }
  return breaks;
}
