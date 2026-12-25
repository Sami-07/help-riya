import { addApp } from "database/account";
import { findUrlProblem } from "database/app-url";
import { afterEach, expect, test, vi } from "vitest";
import { apps, prisma, runWorker, sendTo, until } from "./event-path.ts";

afterEach(() => {
  vi.unstubAllEnvs();
});

// With the setting on, every other test of the event's path sends to an app on 127.0.0.1.
test.each([undefined, "", "false"])(
  "with SEND_TO_PRIVATE_ADDRESSES as %j nothing is sent to a private address, also when a name points at it",
  async (setting) => {
    vi.stubEnv("SEND_TO_PRIVATE_ADDRESSES", setting);
    const app = apps.add();
    const { port } = new URL(app.url);
    const { post, events } = await sendTo([
      app.url,
      app.url.replace("127.0.0.1", "localhost"),
      app.url.replace("127.0.0.1", "[::ffff:127.0.0.1]"),
      `http://[::1]:${port}/`,
      "http://10.0.0.1/",
      "http://192.168.1.1/",
      "https://169.254.169.254/latest/meta-data/",
      "http://[fd12::1]/",
      "http://0.0.0.0/",
    ]);
    await runWorker({ secondsBetweenTries: [600, 600, 600, 600] });
    await post();
    const reasons = async () =>
      (await events()).flatMap(({ deliveries }) =>
        deliveries.flatMap(({ tries }) => tries.map(({ reason }) => reason)),
      );
    await until(async () => (await reasons()).filter(Boolean).length === 9);

    expect(new Set(await reasons())).toEqual(
      new Set([
        "the app's URL points at a private address, and we do not send to those",
      ]),
    );
    expect(app.requests).toEqual([]);
  },
);

test.each([
  ["http://riya:s3cret@orders.shop.in/", "user name or password"],
  ["https://riya@orders.shop.in/", "user name or password"],
  ["orders.shop.in/events", "https://"],
  ["ftp://orders.shop.in/", "https://"],
  ["", "https://"],
])("an app cannot be added with the URL %j", async (url, words) => {
  const { accountId } = await sendTo([]);
  await expect(
    addApp(prisma, { accountId, name: "Orders app", url }),
  ).rejects.toThrow(words);
  expect(await prisma.app.count({ where: { accountId } })).toBe(0);
});

test.each([
  ["https://hooks.trycatchup.cloud/stripe/k7Qm2xVb9TfLw4Zr8NcJ6pHd", true],
  ["https://HOOKS.trycatchup.cloud:443/", true],
  ["http://hooks.trycatchup.cloud/other", true],
  ["https://trycatchup.cloud/webhooks", false],
  ["https://orders.shop.in/hooks.trycatchup.cloud", false],
])("whether %s is refused as one of our own: %s", (url, isRefused) => {
  const problem = findUrlProblem(url, "https://hooks.trycatchup.cloud");
  expect(problem?.includes("receiving URL") ?? false).toBe(isRefused);
});
