import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { AiDestinations, type AiProviderHosts } from "./AiDestinations.tsx";

afterEach(cleanup);

const provider = (name: string, hosts: readonly string[]): AiProviderHosts => ({
	id: `dytest-${name}`,
	name: `DYTEST ${name}`,
	hosts,
});
const shown = (name: string): (string | null)[] => {
	const row = screen.getByText(`DYTEST ${name}`).closest("li");
	if (row === null) throw new Error("DYTEST row not found");
	return within(row)
		.queryAllByRole("listitem")
		.map((host) => host.textContent);
};

describe("the hosts that AI drafting connects to", () => {
	it("lists every host of each provider under that provider's name", () => {
		render(
			<AiDestinations
				providers={[
					provider("one", ["models.example.invalid"]),
					provider("two", ["login.example.invalid", "api.example.invalid"]),
					provider("none", []),
				]}
			/>,
		);
		screen.getByRole("heading", { level: 3, name: "Where AI drafting connects" });
		expect(shown("one")).toEqual(["models.example.invalid"]);
		expect(shown("two")).toEqual(["login.example.invalid", "api.example.invalid"]);
		expect(shown("none")).toEqual([]);
		screen.getByText("It connects to no host.");
	});

	it("shows names and hosts as text, and says when no provider is set up", () => {
		const markup = '<img src=x onerror="alert(1)">';
		const view = render(<AiDestinations providers={[provider(markup, [markup])]} />);
		expect(shown(markup)).toEqual([markup]);
		expect(view.container.querySelector("img")).toBeNull();
		view.rerender(<AiDestinations providers={[]} />);
		screen.getByText("No AI provider is set up.");
		expect(screen.queryByRole("list")).toBeNull();
	});
});
