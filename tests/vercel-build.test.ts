import { execFileSync, execSync, spawn } from "node:child_process";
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
import { addSender, createAccount } from "database/account";
import { createPrisma, type SenderKind } from "database/client";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createOwnDatabase } from "./own-database.ts";

const BUILD_WITHIN_MS = 5 * 60_000;
// The builds hold tens of thousands of small files.
const FILES_WITHIN_MS = 2 * 60_000;
const programs = ["dashboard", ...globSync("*/vercel.json").map(dirname)];

// Takes minutes, and `vercel build` makes links that Windows refuses. `pnpm check:vercel-build` runs it.
describe.runIf(process.env.VERCEL_BUILD)("the builds for Vercel", () => {
  const folder = join(tmpdir(), `catchup-vercel-build-${randomUUID()}`);
  const repo = join(folder, "repo");
  let databaseUrl: string;

  beforeAll(async () => {
    databaseUrl = await createOwnDatabase();
    // What is committed, without `.env`.
    execFileSync("git", ["clone", "--quiet", ".", repo], { stdio: "inherit" });
    mkdirSync(join(repo, ".vercel"));
  }, FILES_WITHIN_MS);

  afterAll(() => {
    rmSync(folder, { recursive: true });
  }, FILES_WITHIN_MS);

  describe.each(programs)("%s", (program) => {
    const output = join(folder, program);

    beforeAll(() => {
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

  describe("the built receiver", () => {
    let url: string;
    let stop: () => void;

    beforeAll(async () => {
      const child = spawn(
        process.execPath,
        ["tests/serve-built.ts", join(folder, "receiver")],
        {
          env: { ...process.env, DATABASE_URL: databaseUrl },
          stdio: ["ignore", "pipe", "inherit"],
        },
      );
      stop = () => child.kill();
      url = await Promise.race([
        once(child.stdout, "data").then(([line]: unknown[]) =>
          String(line).trim(),
        ),
        once(child, "exit").then(() => {
          throw new Error("The built receiver did not start");
        }),
      ]);
    });

    afterAll(() => {
      stop();
    });

    async function answer(path: string, init?: RequestInit) {
      const response = await fetch(url + path, init);
      return [response.status, await response.text()];
    }

    test.each<SenderKind>(["stripe", "shopify", "github", "other"])(
      "saves an event of %s",
      async (kind) => {
        const pool = new pg.Pool({ connectionString: databaseUrl });
        const prisma = createPrisma(pool);
        const { id: accountId } = await createAccount(prisma, {
          clerkUserId: `user_${randomUUID()}`,
          email: "riya@shop.in",
          hasRealInbox: true,
        });
        const sender = await addSender(prisma, {
          accountId,
          kind,
          name: "A sender",
        });
        const body = `{"from": "${kind}",  "city": "Hyderabād"}`;
        expect(
          await answer(`/${kind}/${sender.token}`, { method: "POST", body }),
        ).toEqual([200, "Received"]);
        const [event] = await prisma.event.findMany({
          where: { senderId: sender.id },
        });
        expect(Buffer.from(event?.body ?? []).toString()).toBe(body);
        await prisma.$disconnect();
        await pool.end();
      },
    );

    test("refuses an unknown token", async () => {
      expect(
        await answer("/stripe/unknown", { method: "POST", body: "{}" }),
      ).toEqual([404, "There is no such receiving URL."]);
    });

    test("refuses a GET", async () => {
      expect(await answer("/stripe/unknown")).toEqual([
        405,
        "This URL only accepts events.",
      ]);
    });

    test("refuses an event that Catchup sent itself", async () => {
      const [status] = await answer("/stripe/unknown", {
        method: "POST",
        body: "{}",
        headers: { "Catchup-Event-Id": "1" },
      });
      expect(status).toBe(508);
    });
  });
});
