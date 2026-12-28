// TEST_ONLY: fixed service substitutions, scoped to the actual entry module, and a fixed clock.
import { registerHooks } from 'node:module';

const entry = new URL('../../../src/finite-policy-ci.ts', import.meta.url).href;
const services = new URL('./services.mjs', import.meta.url).href;
const replaced = new Set(['./cargo-graph.ts', './evidence.ts', './inputs.ts', './native-capture.ts', './tool-provenance.ts']);
const now = Date.parse(process.env.TEST_ONLY_POLICY_ENTRY_CASE === 'expired' ? '2027-02-01T00:00:00Z' : '2026-12-24T12:00:00Z');
Date.now = () => now;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (replaced.has(specifier) && context.parentURL?.endsWith('/finite-policy-ci.ts') && context.parentURL !== entry) {
      throw new Error('TEST_ONLY_ENTRY_PARENT_REFUSED');
    }
    if (context.parentURL === entry && replaced.has(specifier)) {
      return { url: services, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});
