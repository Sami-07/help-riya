import { existsSync } from "node:fs";

// Not Node's --env-file flags: Next.js hands them on through NODE_OPTIONS, where Node refuses them.
// A variable that is already set is kept, so for `dev` this machine's database wins over the one in .env.
if (process.argv[2] === "dev") process.loadEnvFile("../.env.development");
if (existsSync("../.env")) process.loadEnvFile("../.env");

await import("next/dist/bin/next");
