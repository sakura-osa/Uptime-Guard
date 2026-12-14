/**
 * Entry point of reports.html. Lives in a file (not an inline <script>) so the production
 * build can bundle it; the dev image loads it unbundled, the same way as every other page.
 */
import { initI18n } from "../i18n.js";
import { startReportsPage } from "./reportsPageShell.js";

await initI18n();
startReportsPage({ configPromise: window.configPromise });
