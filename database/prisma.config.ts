import { defineConfig } from "prisma/config";

export default defineConfig({
  schema: "prisma/schema.prisma",
  datasource: { url: forPrisma(process.env.DIRECT_URL ?? "") },
});

// Prisma's command line reads `verify-full` as "encrypt if you can" and ignores `sslrootcert`, so say both in its own words.
function forPrisma(databaseUrl: string) {
  if (!databaseUrl || databaseUrl.includes("sslmode=disable"))
    return databaseUrl;
  const url = URL.parse(databaseUrl);
  // `new URL` would throw an error that holds the whole text, with the password.
  if (!url) throw new Error("The database URL is not a valid URL");
  const certificate = url.searchParams.get("sslrootcert");
  url.searchParams.set("sslmode", "require");
  url.searchParams.set("sslaccept", "strict");
  if (certificate) url.searchParams.set("sslcert", certificate);
  return url.href;
}
