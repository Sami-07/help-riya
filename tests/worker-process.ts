import { rules } from "database/rules";

const changed: unknown = JSON.parse(process.env.CHANGED_RULES ?? "{}");
if (typeof changed === "object") Object.assign(rules, changed);

// Windows cannot send a stop signal to a process, so there the tests ask for it with a message.
process.on("message", () => process.emit("SIGTERM"));
process.channel?.unref();

await import("worker/main");
