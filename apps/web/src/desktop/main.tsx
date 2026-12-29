import { nativeBackup } from "../recovery/native-backup.ts";
import { createDesktopPage } from "./create-desktop-page.tsx";
import { nativeBridge } from "./native-bridge.ts";
import { nativeShell } from "./native-shell.ts";
import "./page.css";

const root = document.getElementById("root");
if (root === null) throw new Error("Application root unavailable");

const page = createDesktopPage(root, {
	shell: nativeShell(),
	bridge: nativeBridge(),
	backup: nativeBackup(),
});

window.addEventListener("pagehide", function leave(event) {
	if (event.persisted) return;
	window.removeEventListener("pagehide", leave);
	void page.close();
});
