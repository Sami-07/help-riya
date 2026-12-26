import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { createClerkClient } from "@clerk/backend";
import { createToken } from "database/account";
import { demoAddresses } from "database/demo-logins";

const secretKey = process.env.CLERK_SECRET_KEY;
if (!secretKey) throw new Error("CLERK_SECRET_KEY is not set");
const keyKind = /^sk_(live|test)_/.exec(secretKey)?.[1];
if (!keyKind)
  throw new Error("CLERK_SECRET_KEY starts with neither sk_live_ nor sk_test_");
console.log(
  `CLERK_SECRET_KEY is a ${keyKind} key (sk_${keyKind}_), so this uses Clerk's ${keyKind === "live" ? "live" : "development"} setup.`,
);

const { users } = createClerkClient({
  secretKey,
  apiUrl: process.env.CLERK_API_URL,
});
const { data } = await users.getUserList({ emailAddress: demoAddresses });
const existing = new Set(
  data.flatMap((user) =>
    user.emailAddresses.map((email) => email.emailAddress),
  ),
);

const file = resolve(`demo-logins.${keyKind}.txt`);
const saved = existsSync(file) ? readFileSync(file, "utf8") : "";
const passwords = new Map(
  Array.from(
    saved.matchAll(/^(\S+) (\S+)/gm),
    ([, address = "", password = ""]) => [address, password],
  ),
);

const missing = demoAddresses
  .filter((address) => !existing.has(address))
  .map((address) => ({
    address,
    password: passwords.get(address) ?? createToken(),
  }));
if (missing.length > 0) {
  for (const { address, password } of missing) passwords.set(address, password);
  // Before the logins are made: Clerk never shows a password again, so a run that breaks off must not lose one.
  writeFileSync(
    file,
    Array.from(passwords, (login) => `${login.join(" ")}\n`).join(""),
  );
}
for (const { address, password } of missing)
  await users.createUser({ emailAddress: [address], password });

// By number, because the addresses are not to be printed.
const numbersOf = (addresses: string[]) =>
  addresses.map((address) => demoAddresses.indexOf(address) + 1).join(", ") ||
  "none";
const kept = demoAddresses.filter((address) => existing.has(address));
console.log(`Created: ${numbersOf(missing.map(({ address }) => address))}`);
console.log(`Existed already, not changed: ${numbersOf(kept)}`);
console.log(`Addresses and passwords: ${file}`);
const lost = kept.filter((address) => !passwords.has(address));
if (lost.length > 0)
  console.log(`Not in that file, password unknown: ${numbersOf(lost)}`);
