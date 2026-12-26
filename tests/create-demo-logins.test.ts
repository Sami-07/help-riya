import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { demoAddresses } from "database/demo-logins";
import { serve } from "receiver/serve";
import { afterEach, beforeEach, expect, test } from "vitest";
import { z } from "zod";

const root = join(import.meta.dirname, "..");
const newUser = z.strictObject({
  email_address: z.tuple([z.string()]),
  password: z.string(),
});

let folder: string;
let clerk: Awaited<ReturnType<typeof playClerk>>;

beforeEach(async () => {
  folder = mkdtempSync(join(tmpdir(), "catchup-demo-logins-"));
  clerk = await playClerk();
});

afterEach(async () => {
  await clerk.close();
  rmSync(folder, { recursive: true });
});

/** Plays the two calls of Clerk's Backend API that the script makes. Its users are email addresses with a password. */
async function playClerk() {
  const played = {
    users: new Map<string, string>(),
    keys: new Set<string | null>(),
    creates: 0,
    roomFor: Infinity,
  };
  const refuse = (status: number, code: string) =>
    Response.json({ errors: [{ code, message: code }] }, { status });
  const toUser = (address: string) => ({
    object: "user",
    id: `user_${randomUUID()}`,
    email_addresses: [
      { id: `idn_${randomUUID()}`, email_address: address, linked_to: [] },
    ],
    phone_numbers: [],
    web3_wallets: [],
    external_accounts: [],
  });
  const served = await serve(async (request) => {
    const { pathname, searchParams } = new URL(request.url);
    played.keys.add(request.headers.get("authorization"));
    const asked = searchParams.getAll("email_address");
    const found = [...played.users.keys()].filter((address) =>
      asked.includes(address),
    );
    if (request.method === "GET" && pathname === "/v1/users")
      return Response.json(found.map(toUser));
    if (request.method === "GET" && pathname === "/v1/users/count")
      return Response.json({
        object: "total_count",
        total_count: found.length,
      });
    if (request.method !== "POST" || pathname !== "/v1/users")
      return refuse(404, "resource_not_found");
    played.creates += 1;
    const {
      email_address: [address],
      password,
    } = newUser.parse(await request.json());
    if (played.users.size >= played.roomFor)
      return refuse(403, "user_quota_exceeded");
    if (played.users.has(address)) return refuse(422, "form_identifier_exists");
    if (password.length < 8)
      return refuse(422, "form_password_length_too_short");
    played.users.set(address, password);
    return Response.json(toUser(address));
  });
  return Object.assign(played, served);
}

function run(key = "sk_test_played") {
  return new Promise<{ failed: boolean; printed: string }>((done) => {
    execFile(
      process.execPath,
      [join(root, "dashboard/create-demo-logins.ts")],
      {
        cwd: folder,
        env: {
          ...process.env,
          CLERK_SECRET_KEY: key,
          CLERK_API_URL: clerk.url,
        },
      },
      (error, stdout, stderr) => {
        done({ failed: error !== null, printed: stdout + stderr });
      },
    );
  });
}

const readLogins = (name = "demo-logins.test.txt") =>
  new Map(
    readFileSync(join(folder, name), "utf8")
      .trimEnd()
      .split("\n")
      .map((line): [string, string] => {
        const [address = "", password = ""] = line.split(" ");
        return [address, password];
      }),
  );

function expectNoSecrets(printed: string, key = "sk_test_played") {
  for (const secret of [key, ...demoAddresses, ...clerk.users.values()])
    expect(printed).not.toContain(secret);
}

test("the first run makes the 10 logins, and the file has their passwords", async () => {
  const { failed, printed } = await run();
  expect(printed).toContain("is a test key (sk_test_)");
  expect(printed).toContain("Created: 1, 2, 3, 4, 5, 6, 7, 8, 9, 10\n");
  expect(printed).toContain("Existed already, not changed: none\n");
  expect(failed).toBe(false);
  expect([...clerk.users.keys()]).toEqual(demoAddresses);
  expect([...clerk.keys]).toEqual(["Bearer sk_test_played"]);
  expect(readLogins()).toEqual(clerk.users);
  const passwords = [...clerk.users.values()];
  expect(new Set(passwords).size).toBe(10);
  for (const password of passwords)
    expect(password).toMatch(/^[A-Za-z0-9]{24}$/);
  expectNoSecrets(printed);
});

test("a second run makes nothing and keeps every password", async () => {
  await run();
  const users = new Map(clerk.users);
  const { failed, printed } = await run();
  expect(failed).toBe(false);
  expect(printed).toContain("Created: none\n");
  expect(printed).toContain(
    "Existed already, not changed: 1, 2, 3, 4, 5, 6, 7, 8, 9, 10\n",
  );
  expect(clerk.creates).toBe(10);
  expect(clerk.users).toEqual(users);
  expect(readLogins()).toEqual(users);
  expectNoSecrets(printed);
});

test("a run after one that broke off makes the rest, and the file has every password", async () => {
  clerk.roomFor = 4;
  const broken = await run();
  expect(broken.failed).toBe(true);
  expect(broken.printed).toContain("user_quota_exceeded");
  const promised = readLogins();
  for (const password of promised.values())
    expect(broken.printed).not.toContain(password);
  expectNoSecrets(broken.printed);
  expect(clerk.users.size).toBe(4);

  clerk.roomFor = Infinity;
  const { printed } = await run();
  expect(printed).toContain("Created: 5, 6, 7, 8, 9, 10\n");
  expect(clerk.users).toEqual(promised);
  expect(readLogins()).toEqual(promised);
});

test("a login whose password is not in the file is named by its number and left as it is", async () => {
  clerk.users.set("reviewer3@trycatchup.cloud", "made-by-hand");
  const { failed, printed } = await run();
  expect(failed).toBe(false);
  expect(printed).toContain("Not in that file, password unknown: 3\n");
  expect(clerk.users.get("reviewer3@trycatchup.cloud")).toBe("made-by-hand");
  expect(readLogins().size).toBe(9);
  expectNoSecrets(printed);
});

test("the live and the development setup each get a file of their own, and git ignores both", async () => {
  await run();
  clerk.users.clear();
  const { printed } = await run("sk_live_played");
  expect(printed).toContain("is a live key (sk_live_)");
  expectNoSecrets(printed, "sk_live_played");
  const files = readdirSync(folder);
  expect(files).toEqual(["demo-logins.live.txt", "demo-logins.test.txt"]);
  expect(readLogins("demo-logins.live.txt")).toEqual(clerk.users);
  const ignored = await new Promise<string>((done) => {
    execFile("git", ["check-ignore", ...files], { cwd: root }, (_, stdout) => {
      done(stdout);
    });
  });
  expect(ignored.trimEnd().split("\n")).toEqual(files);
});

test("a key that is neither live nor test is refused before Clerk is asked", async () => {
  const { failed, printed } = await run("pk_live_played");
  expect(failed).toBe(true);
  expect(printed).toContain("neither sk_live_ nor sk_test_");
  expect(printed).not.toContain("pk_live_played");
  expect(clerk.keys.size).toBe(0);
});
