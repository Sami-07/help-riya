import { createTestApp } from "../answer.ts";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is not set");

const { fetch } = createTestApp(databaseUrl);

export default { fetch };
