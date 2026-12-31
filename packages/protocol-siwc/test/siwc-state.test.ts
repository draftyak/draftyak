import { describe, expect, it } from "vitest";
import { SiwcState } from "../src/siwc-state.ts";

const STATE = {
	signIn: "signed-in",
	planUsage: "on",
	account: "dytest-owner@draftyak.example",
	notice: null,
	path: "hub",
};
const takes = (value: unknown): boolean => SiwcState.safeParse(value).success;

describe("the state read's answer", () => {
	it("takes each value its members list", () => {
		const listed: Readonly<Record<string, readonly unknown[]>> = {
			signIn: ["none", "declined", "signed-out", "signed-in", "reauth-required"],
			planUsage: ["on", "off"],
			account: [null, "a@b", `${"a".repeat(253)}@`],
			notice: [
				null,
				{ kind: "revoke-unconfirmed" },
				{ kind: "restored" },
				{ kind: "transfer-expired", signInMayHaveFinished: true },
				{ kind: "transfer-expired", signInMayHaveFinished: false },
			],
			path: [null, "hub", "hub-app", "transfer", "cli"],
		};
		expect(Object.keys(listed)).toEqual(Object.keys(STATE));
		for (const [name, values] of Object.entries(listed))
			for (const value of values) {
				const state = { ...STATE, [name]: value };
				expect(SiwcState.parse(state)).toStrictEqual(state);
			}
	});

	it("refuses a missing member, one it doesn't name and any other value", () => {
		for (const name of Object.keys(STATE)) {
			const { [name as keyof typeof STATE]: _, ...rest } = STATE;
			expect([name, takes(rest), takes({ ...STATE, [name]: "DYTEST" })]).toEqual([
				name,
				false,
				false,
			]);
		}
		for (const name of ["accessToken", "refreshToken", "idToken", "code", "clientId"])
			expect([name, takes({ ...STATE, [name]: "DYTEST" })]).toEqual([name, false]);
		const notices: unknown[] = [
			"revoke-unconfirmed",
			{},
			{ kind: "DYTEST" },
			{ kind: "revoke-unconfirmed", signInMayHaveFinished: true },
			{ kind: "restored", idToken: "DYTEST" },
			{ kind: "transfer-expired" },
			{ kind: "transfer-expired", signInMayHaveFinished: 1 },
			{ kind: "transfer-expired", signInMayHaveFinished: true, code: "DYTEST" },
		];
		expect(notices.filter((notice) => takes({ ...STATE, notice }))).toEqual([]);
		const accounts = ["", "a@", "@ab", "abc", "a b@c", "a@b\n", `${"a".repeat(254)}@`];
		expect(accounts.filter((account) => takes({ ...STATE, account }))).toEqual([]);
		expect([undefined, null, [], "DYTEST"].filter(takes)).toEqual([]);
	});
});
