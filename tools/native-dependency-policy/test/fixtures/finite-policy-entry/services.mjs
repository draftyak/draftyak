// TEST_ONLY invented service results. Nothing here supplies an actual tool, input or audit.
import fs from 'node:fs';
import path from 'node:path';

const root = process.env.TEST_ONLY_POLICY_ENTRY_ROOT;
const tracePath = process.env.TEST_ONLY_POLICY_ENTRY_TRACE;
const mode = process.env.TEST_ONLY_POLICY_ENTRY_CASE;
if (!root || !tracePath || path.dirname(tracePath) !== root) throw new Error('TEST_ONLY_TRACE_REFUSED');
const trace = { inputs: null, deny: null, commands: [], config: null };
const save = () => fs.writeFileSync(tracePath, JSON.stringify(trace));
const resourceStatus = () => ({ activeOperations: 0, pendingFiles: 0, complete: true });
const closeResources = async () => resourceStatus();

export function createNativeInputsSource() {
  if (mode === 'throw') throw new Error('TEST_ONLY_PRIVATE_ERROR_MUST_NOT_ESCAPE');
  return {
    capture: async (...args) => {
      trace.inputs = args;
      save();
      return Object.freeze({});
    },
    bindCargoPaths: async () => Object.freeze({}),
    assertUnchanged: async () => undefined,
    resourceStatus,
    closeResources,
  };
}
export function createNativeToolProvenanceSource() {
  let environment;
  return {
    capture: async (_root, _probe, given) => {
      environment = given;
      trace.deny = given.DRAFTYAK_CARGO_DENY;
      save();
      return Object.freeze({});
    },
    nativeToolPath: async (_provenance, name) => (name === 'cargo' ? environment.CARGO : environment.DRAFTYAK_CARGO_DENY),
    assertUnchanged: async () => undefined,
    resourceStatus,
    closeResources,
  };
}
export async function createEvidenceDirectory({ directory }) {
  fs.mkdirSync(directory);
  return Object.freeze({});
}
export const evidenceReaderStatus = () => ({ active: 0, pending: 0 });
export const closeEvidenceReaders = async () => ({ active: 0, pending: 0, attempted: 0, closed: 0 });
export async function readCapturedBytes(_evidence, { id }, stream) {
  if (id === 'full-locked-metadata' && stream === 'stdout') return Buffer.from('{}');
  if (id !== 'finite-policy-check') return Buffer.from('');
  if (stream === 'stdout') return Buffer.from(mode === 'finding' ? ' advisories FAILED\n' : ' advisories ok\n');
  return Buffer.from(mode === 'finding' ? 'error[unsound]: a third advisory\r\n\n::error::injected\n' : '');
}
export async function captureNativeProcess(_evidence, id, { executable, args, cwd, env }) {
  trace.commands.push({ id, executable, args, cwd, env });
  if (id === 'finite-policy-check') trace.config = fs.readFileSync(args[args.indexOf('--config') + 1], 'utf8');
  save();
  return { id, exitCode: mode === 'finding' && id === 'finite-policy-check' ? 1 : 0, signal: null, failure: null };
}
export function projectCargoGraph() {
  const graph = JSON.parse(fs.readFileSync(new URL('../mobile-http-approved-graph.json', import.meta.url), 'utf8'));
  if (mode === 'other-version') graph.tuplePayload[3].find(([crate]) => crate[1] === 'glib')[0][2] = '0.18.6';
  return graph;
}
