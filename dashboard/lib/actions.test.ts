import { SlowSearch } from "database/events";
import * as resend from "database/resend";
import { expect, test, vi } from "vitest";
import { countResendable } from "./actions";
import { filtersOf, readEventsAddress } from "./events-address";

// The login needs Clerk. What the count finds is tested with a real database in tests/search.test.ts.
vi.mock("./account", () => ({
  getAccount: () => Promise.resolve({ id: "riya" }),
  prismaFor: () => ({}),
}));
vi.mock("database/resend", () => ({ countResendable: vi.fn() }));

const count = vi.mocked(resend.countResendable);
const filters = filtersOf(readEventsAddress({ search: "asha" }));

test("the question about a re-send keeps to the search, and a filter that it does not know is refused", async () => {
  await countResendable({ filters });
  expect(count.mock.calls).toEqual([[{}, "riya", { filters }]]);

  const misspelled = { state: "delivered" as const, serch: "asha" };
  await expect(countResendable({ filters: misspelled })).rejects.toThrow(
    "serch",
  );
  expect(count).toHaveBeenCalledOnce();
});

test("when the search is too slow for the question, she reads that", async () => {
  count.mockRejectedValueOnce(new SlowSearch());
  expect(await countResendable({ filters })).toBe(
    "This search took too long. Type more of the text.",
  );
});
