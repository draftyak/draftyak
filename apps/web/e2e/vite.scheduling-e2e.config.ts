import type { UserConfig } from "vite";
import { fixtureConfig } from "../vite.e2e.config.ts";

const config: UserConfig = fixtureConfig("scheduling");

export default config;
