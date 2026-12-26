import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.HOSTLET_PORT = '0';
process.env.HOSTLET_HOST = '127.0.0.1';
process.env.HOSTLET_LOG = 'silent';
const [{ startHost }, { memberInput }] = await Promise.all([
  import('../dist/main.js'), import('../dist/core/ops.js'),
]);
const home = mkdtempSync(join(tmpdir(), 'hostlet-sdk-'));
let ops;
try {
  const host = await startHost(['--home', home]);
  try {
    if (host.problems.length) throw new Error(host.problems.join('\n'));
    ops = host.runtime.get('entry').ops().ops.filter((op) => op.sdk);
  } finally {
    await host.stop();
  }
} finally {
  rmSync(home, { recursive: true, force: true });
}

/** Convert the JSON Schema shapes used in operation declarations. */
function typeOf(schema = {}) {
  if (schema.enum) return schema.enum.length ? schema.enum.map((value) => JSON.stringify(value)).join(' | ') : 'never';
  const { oneOf, anyOf, ...base } = schema;
  const choices = oneOf ?? anyOf;
  if (choices) {
    return choices.map((choice) => typeOf({
      ...base, ...choice,
      properties: { ...base.properties, ...choice.properties },
      required: [...new Set([...(base.required ?? []), ...(choice.required ?? [])])],
    })).join(' | ');
  }
  if (Array.isArray(schema.type)) return schema.type.map((type) => typeOf({ ...schema, type })).join(' | ');
  switch (schema.type) {
    case 'string':
    case 'number':
    case 'boolean':
    case 'null':
      return schema.type;
    case 'integer':
      return 'number';
    case 'array':
      return `Array<${typeOf(schema.items)}>`;
    case 'object': {
      const fields = Object.entries(schema.properties ?? {});
      const additional = schema.patternProperties?.['.*'] ?? schema.additionalProperties;
      if (fields.length === 0) {
        const valueType = additional === false ? 'never' : typeof additional === 'object' ? typeOf(additional) : 'unknown';
        return `Record<string, ${valueType}>`;
      }
      const required = new Set(schema.required);
      const members = fields.map(([name, field]) => `${JSON.stringify(name)}${required.has(name) ? '' : '?'}: ${typeOf(field)}`);
      if (additional === true) members.push('[key: string]: unknown');
      return `{ ${members.join('; ')} }`;
    }
    default:
      return 'unknown';
  }
}

const groupOf = (op) => op.name.split('.')[0];
const methodOf = (op) => op.name.split('.')[1];
const alias = (op) => op.name.split(/[._]/).map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join('');
const renderGroups = (operations, methodLine) => [...Map.groupBy(operations, groupOf)].map(([group, items]) =>
  `  ${JSON.stringify(group)}: {\n${items.map(methodLine).join('\n')}\n  },`).join('\n');
const generated = '// Generated from the host operation declarations.\n';
const client = `${generated}import { invoke } from './transport.js';

export function createClient(transport) {
  return {
${renderGroups(ops, (op) => `    ${JSON.stringify(methodOf(op))}: (args) => invoke(transport, ${[op.name, ...op.http.slice(0, 2)].map((value) => JSON.stringify(value)).join(', ')}, args),`)}
  };
}
`;

const methodType = (op, input, inputName, outputName) => `    ${JSON.stringify(methodOf(op))}(args${input.required?.length ? '' : '?'}: ${inputName}): Promise<${outputName}>;`;
const memberOps = ops.filter((op) => op.agent);
const memberInputs = new Map(memberOps.map((op) => [op, memberInput(op.input, op)]));
const types = `${generated}import type { Caller } from '../core/entry.js';
import type { InvokeTransport, Transport } from './transport.js';
export type { HttpTransport, InvokeTransport, Transport } from './transport.js';

${ops.map((op) => `export type ${alias(op)}Input = ${typeOf(op.input)};\nexport type ${alias(op)}Output = ${typeOf(op.output)};`).join('\n\n')}

export interface Client {
${renderGroups(ops, (op) => methodType(op, op.input, alias(op) + 'Input', alias(op) + 'Output'))}
}

export interface MemberClient {
${renderGroups(memberOps, (op) => methodType(
  op, memberInputs.get(op), typeOf(memberInputs.get(op)), alias(op) + 'Output' + (op.agent === 'approve' || op.reach === 'below' ? ' | string' : ''),
))}
}

type MemberTransport = InvokeTransport & { caller: Caller & Required<Pick<Caller, 'member' | 'topicId'>> & { approved?: undefined } };
export declare function createClient(transport: MemberTransport): MemberClient;
export declare function createClient(transport: Transport): Client;
`;

const sdk = new URL('../dist/sdk/', import.meta.url);
writeFileSync(new URL('client.js', sdk), client);
writeFileSync(new URL('client.d.ts', sdk), types);
appendFileSync(new URL('index.js', sdk), "export { createClient } from './client.js';\n");
appendFileSync(new URL('index.d.ts', sdk), "export * from './client.js';\n");
