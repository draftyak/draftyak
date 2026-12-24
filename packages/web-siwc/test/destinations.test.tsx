import { AiDestinations } from "../../../apps/web/src/index.ts";
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { SIWC_API_HOST, SIWC_ISSUER_HOST } from "../../protocol-siwc/src/siwc-l2.ts";
import { INSTANCE } from "./support/plan.tsx";

afterEach(cleanup);

it("lists the sign-in's host and the API's host for an instance on the plan", () => {
	render(
		<AiDestinations
			providers={[
				{ id: INSTANCE, name: "DYTEST plan", hosts: [SIWC_ISSUER_HOST, SIWC_API_HOST] },
				{ id: "dytest-other", name: "DYTEST other", hosts: ["models.example.invalid"] },
			]}
		/>,
	);
	const row = screen.getByText("DYTEST plan").closest("li");
	if (row === null) throw new Error("DYTEST row not found");
	expect(
		within(row)
			.getAllByRole("listitem")
			.map((host) => host.textContent),
	).toEqual(["auth.openai.com", "api.openai.com"]);
});
