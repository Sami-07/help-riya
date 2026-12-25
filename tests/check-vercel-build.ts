import { execFileSync, execSync } from "node:child_process";
import {
  existsSync,
  globSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const START = `
  import { readFileSync } from "node:fs";
  import { pathToFileURL } from "node:url";
  const config = process.argv[1];
  const { handler } = JSON.parse(readFileSync(config, "utf8"));
  const { default: program } = await import(new URL(handler, pathToFileURL(config)));
  const { status } = await program.fetch(new Request("http://127.0.0.1/"));
  console.log("The built program started and answered GET / with", status);
  process.exit();
`;

/** Builds a program as Vercel does, from what is committed and without a login, and starts what came out. */
function check(program: string) {
  const folder = mkdtempSync(join(tmpdir(), "catchup-vercel-build-"));
  const repo = join(folder, "repo");
  const output = join(folder, "output");
  try {
    execFileSync("git", ["clone", "--quiet", ".", repo], { stdio: "inherit" });
    mkdirSync(join(repo, ".vercel"));
    // With this file there the build does not ask Vercel for the project.
    writeFileSync(
      join(repo, ".vercel/project.json"),
      JSON.stringify({
        projectId: "none",
        orgId: "none",
        settings: { framework: null, rootDirectory: program },
      }),
    );
    execSync(
      "npx --yes vercel@69.10.0 build --prod --yes --standalone --output ../output --global-config ../no-login",
      {
        cwd: repo,
        env: { ...process.env, VERCEL_TELEMETRY_DISABLED: "1" },
        stdio: "inherit",
      },
    );

    const functions = globSync("functions/**/.vc-config.json", { cwd: output });
    if (functions.length === 0)
      throw new Error(`${program} has no function in its build`);
    for (const config of functions) {
      execFileSync(
        process.execPath,
        ["--input-type=module", "--eval", START, join(output, config)],
        {
          env: {
            ...process.env,
            DATABASE_URL:
              "postgresql://nobody@127.0.0.1:1/none?sslmode=disable",
          },
          stdio: "inherit",
        },
      );
      const certificate = "database/prod-ca-2021.crt";
      if (!existsSync(join(output, config, "..", certificate)))
        throw new Error(`${program} is built without ${certificate}`);
    }

    const published = globSync("static/**/*.*", { cwd: output });
    if (published.length > 0)
      throw new Error(`${program} publishes ${published.join(", ")}`);
  } finally {
    rmSync(folder, { recursive: true });
  }
}

const programs = globSync("*/vercel.json").map(dirname);
if (programs.length === 0) throw new Error("No program has a vercel.json");
programs.forEach(check);
