import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { SetupScreen } from "../setup/SetupScreen.tsx";
import { nativeShell } from "./native-shell.ts";
import "./page.css";

const root = document.getElementById("root");
if (root === null) throw new Error("Application root unavailable");

createRoot(root).render(
	<StrictMode>
		<QueryClientProvider client={new QueryClient()}>
			<SetupScreen shell={nativeShell()} />
		</QueryClientProvider>
	</StrictMode>,
);
