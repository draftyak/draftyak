import { createDesktopPage } from "./create-desktop-page.tsx";
import { nativeShell } from "./native-shell.ts";
import { nativeBridge } from "./unavailable-bridge.ts";
import "./page.css";

const root = document.getElementById("root");
if (root === null) throw new Error("Application root unavailable");

const page = createDesktopPage(root, { shell: nativeShell(), bridge: nativeBridge() });

window.addEventListener("pagehide", function leave(event) {
	if (event.persisted) return;
	window.removeEventListener("pagehide", leave);
	void page.close();
});
