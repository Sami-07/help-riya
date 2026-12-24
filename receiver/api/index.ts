import { createReceiver } from "../receive.ts";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is not set");

const { fetch } = createReceiver(databaseUrl);

export default { fetch };
