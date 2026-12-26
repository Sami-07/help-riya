import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { createPrisma, type openPool, schemasOf } from "database/client";
import { findEvent } from "database/event";
import { createReceiver } from "receiver/receive";
import { serve } from "receiver/serve";
import { expect } from "vitest";
import { checkNothingDisagrees } from "./check-nothing-disagrees.ts";
import { copyMigrations } from "./copy-migrations.ts";
import { playApps } from "./play-apps.ts";
import { startWorker } from "./start-worker.ts";

export function migrate(databaseUrl: string) {
  const env = { ...process.env, DIRECT_URL: databaseUrl, DO_NOT_TRACK: "1" };
  const cwd = join(import.meta.dirname, "../database");
  const copy = copyMigrations(join(cwd, "prisma"));
  try {
    const prisma = join(cwd, "node_modules/prisma/build/index.js");
    execFileSync(
      process.execPath,
      [prisma, "migrate", "deploy", "--schema", join(copy, "schema.prisma")],
      { cwd, env, stdio: ["ignore", "ignore", "inherit"] },
    );
  } finally {
    rmSync(copy, { recursive: true });
  }
  execFileSync(process.execPath, ["create-queue.ts"], { cwd, env });
}

/** Saves events through one URL and delivers them through the other, to an app that works and one that recovers. */
export async function deliverThroughBothPorts(
  pooled: string,
  direct: string,
  pool: ReturnType<typeof openPool>,
) {
  const schemas = schemasOf(direct);
  const prisma = createPrisma(pool, schemas.tables);
  const apps = await playApps();
  const working = apps.add();
  const recovering = apps.add();
  recovering.switch = "failing";
  const { id: accountId, senders } = await prisma.account.create({
    data: {
      clerkUserId: "scratch",
      email: "riya@shop.in",
      hasRealInbox: false,
      senders: { create: { kind: "stripe", name: "Stripe", token: "scratch" } },
    },
    include: { senders: true },
  });
  for (const { url } of [working, recovering]) {
    await prisma.app.create({
      data: {
        accountId,
        name: `App at ${url}`,
        kind: "own_url",
        url,
        routes: { create: { senderId: senders[0]?.id ?? "" } },
      },
    });
  }

  const receiver = createReceiver(pooled);
  const served = await serve(receiver.fetch);
  const worker = await startWorker(direct, {
    secondsBetweenTries: [1, 1, 1, 1],
    secondsBetweenChecks: 1,
  });

  try {
    for (const body of ["one", "two", "three"]) {
      // Far from the database the first event can take longer than the 4.5 seconds, so send again as a sender would.
      await expect
        .poll(
          async () => {
            const started = Date.now();
            const { status } = await fetch(`${served.url}/stripe/scratch`, {
              method: "POST",
              body,
            });
            console.log(
              `"${body}" was answered ${String(status)} in ${String(Date.now() - started)} ms`,
            );
            return status;
          },
          { timeout: 30_000 },
        )
        .toBe(200);
    }
    await expect
      .poll(
        () =>
          prisma.try.count({ where: { kind: "check", outcome: "failure" } }),
        { timeout: 60_000, interval: 500 },
      )
      .toBeGreaterThan(0);
    recovering.switch = "working";
    await expect
      .poll(() => prisma.delivery.count({ where: { state: "waiting" } }), {
        timeout: 90_000,
        interval: 1_000,
      })
      .toBe(0);
  } finally {
    await worker.stop();
    await served.close();
    await receiver.close();
  }
  expect(worker.errors()).toBe("");
  await checkNothingDisagrees(prisma, pool, apps, schemas.queue);

  const saved = await prisma.event.findMany({ orderBy: { id: "asc" } });
  expect(saved).toHaveLength(3);
  for (const { id } of saved) {
    const event = await findEvent(prisma, accountId, id);
    expect(event?.deliveries.map(({ state }) => state)).toEqual([
      "delivered",
      "delivered",
    ]);
    const [first] = event?.deliveries[0]?.tries ?? [];
    console.log(
      `Request started ${String((first?.startedAt.getTime() ?? 0) - (event?.receivedAt.getTime() ?? 0))} ms after the event arrived`,
    );
  }
  await prisma.$disconnect();
  await apps.close();
}
