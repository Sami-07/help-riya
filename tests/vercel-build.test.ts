import {
  type ChildProcess,
  execFileSync,
  execSync,
  spawn,
} from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  existsSync,
  globSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { addSender, addTestApp, createAccount } from "database/account";
import { createPrisma, type SenderKind } from "database/client";
import { setTestAppSwitch } from "database/test-app";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createOwnDatabase } from "./own-database.ts";

const BUILD_WITHIN_MS = 5 * 60_000;
// The builds hold tens of thousands of small files.
const FILES_WITHIN_MS = 2 * 60_000;
const programs = globSync("*/vercel.json").map(dirname);

// Takes minutes, and `vercel build` makes links that Windows refuses. `pnpm check:vercel-build` runs it.
describe.runIf(process.env.VERCEL_BUILD)("the builds for Vercel", () => {
  const folder = join(tmpdir(), `catchup-vercel-build-${randomUUID()}`);
  const repo = join(folder, "repo");
  let databaseUrl: string;
  let pool: pg.Pool;
  let prisma: ReturnType<typeof createPrisma>;
  let accountId: string;

  beforeAll(async () => {
    databaseUrl = await createOwnDatabase();
    pool = new pg.Pool({ connectionString: databaseUrl });
    prisma = createPrisma(pool);
    const account = await createAccount(prisma, {
      clerkUserId: `user_${randomUUID()}`,
      email: "riya@shop.in",
      hasRealInbox: true,
    });
    accountId = account.id;
    // What is committed, without `.env`.
    execFileSync("git", ["clone", "--quiet", ".", repo], { stdio: "inherit" });
    mkdirSync(join(repo, ".vercel"));
    execSync("pnpm install --frozen-lockfile", {
      cwd: repo,
      // `vercel build` sets it too. Without it pnpm would see other settings there and install again.
      env: { ...process.env, CI: "1" },
      stdio: "inherit",
    });
  }, FILES_WITHIN_MS);

  afterAll(async () => {
    await prisma.$disconnect();
    await pool.end();
    rmSync(folder, { recursive: true });
  }, FILES_WITHIN_MS);

  describe.each(programs)("%s", (program) => {
    const output = join(folder, program);

    beforeAll(() => {
      // Vercel brings `node_modules` back from the last build, but not this folder.
      rmSync(join(repo, "database/generated"), {
        recursive: true,
        force: true,
      });
      // With this file there the build does not ask Vercel for the project. The `vercel.json` of a program wins over it.
      writeFileSync(
        join(repo, ".vercel/project.json"),
        JSON.stringify({
          projectId: "none",
          orgId: "none",
          settings: { framework: "nextjs", rootDirectory: program },
        }),
      );
      execSync(
        `npx --yes vercel@69.10.0 build --prod --yes --standalone --output ../${program} --global-config ../no-login`,
        {
          cwd: repo,
          env: {
            ...process.env,
            DATABASE_URL: databaseUrl,
            // The build of the dashboard only looks at its form. It names no real Clerk setup.
            NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: `pk_test_${btoa("clerk.example.test$")}`,
            VERCEL_TELEMETRY_DISABLED: "1",
          },
          stdio: "inherit",
          timeout: BUILD_WITHIN_MS,
        },
      );
    }, BUILD_WITHIN_MS);

    const functions = () =>
      globSync("functions/**/.vc-config.json", { cwd: output })
        .map((config) => join(output, dirname(config)))
        // It runs before a page and never asks the database.
        .filter((path) => !path.endsWith("_middleware.func"));

    test("runs on Node 22, as this check does", () => {
      expect(process.version).toMatch(/^v22\./);
      expect(functions()).not.toEqual([]);
      for (const path of functions())
        expect(
          JSON.parse(readFileSync(join(path, ".vc-config.json"), "utf8")),
        ).toMatchObject({ runtime: "nodejs22.x" });
    });

    test("has the database's certificate in every function", () => {
      expect(
        functions().filter(
          (path) => !existsSync(join(path, "database/prod-ca-2021.crt")),
        ),
      ).toEqual([]);
    });

    test("publishes no source file", () => {
      expect(globSync("static/**/*.{ts,tsx}", { cwd: output })).toEqual([]);
    });
  });

  function start(program: string) {
    let url: string;
    let child: ChildProcess;

    beforeAll(async () => {
      child = spawn(
        process.execPath,
        ["tests/serve-built.ts", join(folder, program)],
        {
          env: { ...process.env, DATABASE_URL: databaseUrl },
          stdio: ["ignore", "pipe", "inherit"],
        },
      );
      if (!child.stdout) throw new Error("The child has no output");
      url = await Promise.race([
        once(child.stdout, "data").then(([line]: unknown[]) =>
          String(line).trim(),
        ),
        once(child, "exit").then(() => {
          throw new Error(`The built ${program} did not start`);
        }),
      ]);
    });

    afterAll(() => {
      child.kill();
    });

    return async (path: string, init?: RequestInit) => {
      const response = await fetch(url + path, init);
      return [response.status, await response.text()];
    };
  }

  describe("the built receiver", () => {
    const ask = start("receiver");

    test.each<SenderKind>(["stripe", "shopify", "github", "other"])(
      "saves an event of %s",
      async (kind) => {
        const sender = await addSender(prisma, {
          accountId,
          kind,
          name: `A sender of ${kind}`,
        });
        const body = `{"from": "${kind}",  "city": "Hyderabād"}`;
        expect(
          await ask(`/${kind}/${sender.token}`, { method: "POST", body }),
        ).toEqual([200, "Received"]);
        const [event] = await prisma.event.findMany({
          where: { senderId: sender.id },
        });
        expect(Buffer.from(event?.body ?? []).toString()).toBe(body);
      },
    );

    test("refuses an unknown token", async () => {
      expect(
        await ask("/stripe/unknown", { method: "POST", body: "{}" }),
      ).toEqual([404, "There is no such receiving URL."]);
    });

    test("refuses a GET", async () => {
      expect(await ask("/stripe/unknown")).toEqual([
        405,
        "This URL only accepts events.",
      ]);
    });

    test("refuses an event that Catchup sent itself", async () => {
      const [status] = await ask("/stripe/unknown", {
        method: "POST",
        body: "{}",
        headers: { "Catchup-Event-Id": "1" },
      });
      expect(status).toBe(508);
    });
  });

  describe("the built test app", () => {
    const ask = start("test-app");
    const event = {
      method: "POST",
      body: "{}",
      headers: { "Catchup-Event-Id": randomUUID() },
    };

    test("answers as its switch says, and writes the event down", async () => {
      const { id, url } = await addTestApp(
        prisma,
        { accountId, name: "Test app" },
        "http://127.0.0.1",
      );
      const { pathname } = new URL(url);
      expect(await ask(pathname, event)).toEqual([200, "OK"]);
      await setTestAppSwitch(prisma, accountId, id, "failing");
      expect(await ask(pathname, event)).toEqual([
        500,
        "This test app is switched to Failing.",
      ]);
      expect(
        await prisma.testAppReceipt.findMany({ where: { appId: id } }),
      ).toMatchObject([{ timesReceived: 2 }]);
    });

    test("refuses an unknown token", async () => {
      expect(await ask("/unknown", event)).toEqual([
        404,
        "There is no such test app.",
      ]);
    });

    test("refuses a GET", async () => {
      expect(await ask("/unknown")).toEqual([
        405,
        "This URL only accepts events.",
      ]);
    });
  });
});
