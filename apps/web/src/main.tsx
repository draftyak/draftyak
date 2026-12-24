import { loadComposition } from "./app/compositions.ts";
import { mountApplication } from "./app/mount-application.tsx";
import { createUnavailableSpaPlatform } from "./platform/spa-platform.ts";

const element = document.getElementById("root");
if (element === null) throw new Error("Application root unavailable");

const application = mountApplication(element, {
	// A normal browser can't sign in to a hub yet. The desktop app passes its own platform here.
	platform: createUnavailableSpaPlatform(),
	baseUrl: new URL("https://hub.invalid/"),
	load: loadComposition,
});

window.addEventListener("pagehide", function leave(event) {
	if (event.persisted) return;
	window.removeEventListener("pagehide", leave);
	void application.close();
});
