import { createDesktopPage } from "./create-desktop-page.tsx";
import { nativeShell } from "./native-shell.ts";
import { createUnavailableBridge } from "./unavailable-bridge.ts";
import "./page.css";

const root = document.getElementById("root");
if (root === null) throw new Error("Application root unavailable");

const page = createDesktopPage(root, {
	shell: nativeShell(),
	// The one place that names the bridge. Until the native app carries the hub's answers, none come.
	bridge: createUnavailableBridge(),
});

window.addEventListener("pagehide", function leave(event) {
	if (event.persisted) return;
	window.removeEventListener("pagehide", leave);
	void page.close();
});
