import { PgBoss } from "pg-boss";
import { connectionTo, schemasOf } from "./client.ts";
import { DELIVERY_QUEUE, MESSAGE_QUEUE } from "./queue.ts";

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
const deliveries = {
  notify: true,
  expireInSeconds: 20,
  // Our own tables count the tries. A job that pg-boss gave up on would leave its delivery Waiting for ever.
  retryLimit: 1_000_000,
  // So would a job that pg-boss deletes because the worker was stopped for too long. This is 10 years.
  retentionSeconds: 10 * 365 * 24 * 60 * 60,
};
// The next look for due messages comes anyway, so a look that failed is not repeated.
const messages = { notify: true, retryLimit: 0, deleteAfterSeconds: 60 * 60 };
for (const [name, options] of [
  [DELIVERY_QUEUE, deliveries],
  [MESSAGE_QUEUE, messages],
] as const) {
  await boss.createQueue(name, options);
  // Creating a queue that is already there changes nothing.
  await boss.updateQueue(name, options);
}
await boss.stop();
