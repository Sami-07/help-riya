import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { serve } from "receiver/serve";
import { z } from "zod";

/** Serves what `vercel build` made, with the routes of the build: https://vercel.com/docs/build-output-api/configuration#routes */
const output = process.argv[2] ?? "";
const read = (path: string): unknown =>
  JSON.parse(readFileSync(join(output, path), "utf8"));
const { handler } = z
  .object({ handler: z.string() })
  .parse(read("functions/index.func/.vc-config.json"));
const { default: built } = z
  .object({
    default: z.object({
      fetch: z.custom<(request: Request) => Promise<Response>>(
        (value) => typeof value === "function",
      ),
    }),
  })
  .parse(
    await import(
      pathToFileURL(join(output, "functions/index.func", handler)).href
    ),
  );
const { routes } = z
  .object({
    routes: z.array(
      z.object({
        handle: z.string().optional(),
        src: z.string().optional(),
        dest: z.string().optional(),
        transforms: z
          .array(z.object({ type: z.string(), args: z.string() }))
          .default([]),
      }),
    ),
  })
  .parse(read("config.json"));

let phase = "";
const usual = routes.filter(({ handle }) => {
  if (handle) phase = handle;
  return !handle && (phase === "" || phase === "filesystem");
});

const { url } = await serve(async (request) => {
  const { pathname, origin } = new URL(request.url);
  for (const { src, dest, transforms } of usual) {
    const pattern = new RegExp(`^(?:${src ?? ""})$`);
    if (!pattern.test(pathname)) continue;
    if (dest !== "/") break;
    const path = transforms.find(({ type }) => type === "request.path")?.args;
    return built.fetch(
      new Request(
        origin + (path ? pathname.replace(pattern, path) : pathname),
        request,
      ),
    );
  }
  return new Response("No route leads to the function", { status: 404 });
});
console.log(url);
