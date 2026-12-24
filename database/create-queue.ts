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
const options = {
  notify: true,
  expireInSeconds: 20,
  // Our own tables count the tries. A job that pg-boss gave up on would leave its delivery Waiting for ever.
  retryLimit: 1_000_000,
  // So would a job that pg-boss deletes because the worker was stopped for too long. This is 10 years.
  retentionSeconds: 10 * 365 * 24 * 60 * 60,
};
await boss.createQueue(DELIVERY_QUEUE, options);
// Creating a queue that is already there changes nothing.
await boss.updateQueue(DELIVERY_QUEUE, options);
await boss.stop();
