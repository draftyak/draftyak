import { expect, it } from "vitest";
import { accountPorts, type ChannelAccounts } from "../../src/channels/account-ports.ts";
import type {
	AccountConnectPort,
	AccountDisconnectPort,
} from "../../src/identity/pending-admin/accounts.ts";

const port = <T>(name: string): T => Object.freeze({ name }) as T;
const channel = (account: string): Required<ChannelAccounts> => ({
	connect: (id) => (id === account ? port<AccountConnectPort>(`connect ${id}`) : undefined),
	disconnect: (id) =>
		id === account ? port<AccountDisconnectPort>(`disconnect ${id}`) : undefined,
});

it("gives an account to the channel that answers for it", () => {
	const ports = accountPorts([channel("mail"), channel("chat")]);
	expect(ports.connect?.("mail")).toEqual({ name: "connect mail" });
	expect(ports.connect?.("chat")).toEqual({ name: "connect chat" });
	expect(ports.disconnect?.("chat")).toEqual({ name: "disconnect chat" });
	expect(ports.connect?.("nobody")).toBeUndefined();
	expect(ports.disconnect?.("nobody")).toBeUndefined();
});

it("offers only what some channel can carry out", () => {
	const { connect, disconnect } = channel("chat");
	expect(accountPorts([])).toEqual({});
	expect(Object.keys(accountPorts([{ connect }, {}]))).toEqual(["connect"]);
	expect(Object.keys(accountPorts([{}, { disconnect }]))).toEqual(["disconnect"]);
});

it("passes a channel's refusal on instead of asking the next one", () => {
	const refusal = new Error("DYTEST refused");
	const refusing: ChannelAccounts = {
		connect: () => {
			throw refusal;
		},
	};
	expect(() => accountPorts([refusing, channel("chat")]).connect?.("chat")).toThrow(refusal);
});

it("calls a channel's methods on the channel", () => {
	class Slack implements ChannelAccounts {
		readonly #account = "chat";
		connect(id: string): AccountConnectPort | undefined {
			return id === this.#account ? port<AccountConnectPort>("own") : undefined;
		}
	}
	expect(accountPorts([new Slack()]).connect?.("chat")).toEqual({ name: "own" });
});
