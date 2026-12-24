import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import {
	createSiwcInstanceGate,
	SIWC_BUSY_LINE,
	SIWC_NOT_SIWC_LINE,
} from "../src/instance-gate.ts";

const A = "01JB0000000000000000000001";
const B = "01JB0000000000000000000002";

it("One holder per instance", () => {
	const gate = createSiwcInstanceGate();
	for (const first of ["sign-in", "disconnect"] as const) {
		const release = gate.enter(A, first);
		expect(release).toBeTypeOf("function");
		expect(gate.enter(A, "sign-in")).toBeUndefined();
		expect(gate.enter(A, "disconnect")).toBeUndefined();
		const other = gate.enter(B, first === "sign-in" ? "disconnect" : "sign-in");
		expect(other).toBeTypeOf("function");
		other?.();
		release?.();
		const again = gate.enter(A, "sign-in");
		expect(again).toBeTypeOf("function");
		again?.();
	}
	expect(() => gate.enter(A, "revoke" as "sign-in")).toThrow(TypeError);
});

it("holder names the kind", () => {
	const gate = createSiwcInstanceGate();
	expect(gate.holder(A)).toBeUndefined();
	const signIn = gate.enter(A, "sign-in");
	const disconnect = gate.enter(B, "disconnect");
	expect(gate.holder(A)).toBe("sign-in");
	expect(gate.holder(B)).toBe("disconnect");
	signIn?.();
	disconnect?.();
	expect(gate.holder(A)).toBeUndefined();
	expect(gate.holder(B)).toBeUndefined();
});

it("Release is idempotent", () => {
	const gate = createSiwcInstanceGate();
	const first = gate.enter(A, "sign-in");
	first?.();
	const later = gate.enter(A, "disconnect");
	expect(later).toBeTypeOf("function");
	first?.();
	first?.();
	expect(gate.holder(A)).toBe("disconnect");
	expect(gate.enter(A, "sign-in")).toBeUndefined();
	later?.();
	later?.();
	expect(gate.holder(A)).toBeUndefined();
	const separate = createSiwcInstanceGate();
	expect(separate.enter(A, "sign-in")).toBeTypeOf("function");
});

it("The shared lines", () => {
	expect(SIWC_NOT_SIWC_LINE).toBe("That AI instance doesn't sign in with ChatGPT.");
	expect(SIWC_BUSY_LINE).toBe("Another sign-in or disconnect is running. Try again when it ends.");
	for (const line of [SIWC_NOT_SIWC_LINE, SIWC_BUSY_LINE])
		expect(line).toMatch(/^[\x20-\x7e]{1,8192}$/);
});

it("The module imports nothing", () => {
	const source = readFileSync(new URL("../src/instance-gate.ts", import.meta.url), "utf8");
	expect(source).not.toMatch(/^\s*import\b/m);
	expect(source).not.toMatch(/\bimport\s*\(/);
	expect(source).not.toMatch(/\bimport\s+type\b/);
	expect(source).not.toMatch(/^\s*export\s+(?:type\s+)?(?:\*|\{[^}]*\})\s*from\b/m);
	expect(source).not.toMatch(/\bfrom\s*["']/);
	expect(source).not.toMatch(/\brequire\s*\(/);
	expect(source).toContain("export interface SiwcSignInHints");
	expect(source).toContain("export interface SiwcSignInHint ");
});
