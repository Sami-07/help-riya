import { expect, test } from "vitest";
import { keepNewest } from "./keep-newest";

function openRead() {
  let come: (line: string) => void = () => undefined;
  const line = new Promise<string>((done) => (come = done));
  return { line, come };
}

function openReads() {
  const shown: (string | null)[] = [];
  return { shown, read: keepNewest<string>((line) => shown.push(line)) };
}

test("reads that each take longer than the time to the next one are all shown", async () => {
  const { shown, read } = openReads();
  const [first, second] = [openRead(), openRead()];
  const areRead = [read(first.line), read(second.line)];
  first.come("first");
  await areRead[0];
  expect(shown).toEqual(["first"]);
  second.come("second");
  await areRead[1];
  expect(shown).toEqual(["first", "second"]);
});

test("a read that comes after a newer one is not shown", async () => {
  const { shown, read } = openReads();
  const slow = openRead();
  const isRead = read(slow.line);
  await read(Promise.resolve("new"));
  slow.come("old");
  await isRead;
  expect(shown).toEqual(["new"]);
});

test("a read that breaks off takes the old line away", async () => {
  const { shown, read } = openReads();
  await read(Promise.resolve("old"));
  await read(Promise.reject(new Error("The connection broke")));
  expect(shown).toEqual(["old", null]);
});
