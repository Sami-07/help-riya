import { PgBoss } from "pg-boss";
import { connectionTo, schemasOf } from "./client.ts";
import { DELIVERY_QUEUE } from "./queue.ts";

const connectionString = process.env.DIRECT_URL;
if (!connectionString) throw new Error("DIRECT_URL is not set");

const boss = new PgBoss({
  ...connectionTo(connectionString),
  schema: schemasOf(connectionString).queue,
  supervise: false,
  schedule: false,
  registerInstance: false,
});
boss.on("error", (error) => {
  throw error;
});
await boss.start();
await boss.createQueue(DELIVERY_QUEUE, {
  notify: true,
  expireInSeconds: 20,
  // Our own tables count the tries. A job that pg-boss gave up on would leave its delivery Waiting for ever.
  retryLimit: 1_000_000,
});
await boss.stop();
