import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
const __dirname = path.dirname(fileURLToPath(import.meta.url));
function parseAndLoadEnv(filePath) {
    if (!fs.existsSync(filePath))
        return;
    const content = fs.readFileSync(filePath, "utf8");
    for (const rawLine of content.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith("#"))
            continue;
        const cleaned = line.startsWith("export ") ? line.slice(7).trim() : line;
        const eqIndex = cleaned.indexOf("=");
        if (eqIndex <= 0)
            continue;
        const key = cleaned.slice(0, eqIndex).trim();
        if (!key || Object.prototype.hasOwnProperty.call(process.env, key))
            continue;
        let value = cleaned.slice(eqIndex + 1).trim();
        if ((value.startsWith('"') && value.endsWith('"')) ||
            (value.startsWith("'") && value.endsWith("'"))) {
            value = value.slice(1, -1);
        }
        process.env[key] = value;
    }
}
// Load server/.env first, then standalone/.env as fallback (never overrides existing env vars)
parseAndLoadEnv(path.resolve(__dirname, "../.env"));
parseAndLoadEnv(path.resolve(__dirname, "../../.env"));
//# sourceMappingURL=env.js.map