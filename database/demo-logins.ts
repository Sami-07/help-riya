/** The ready-made logins, which visitors share. Nobody has an inbox at these addresses. */
export const demoAddresses = Array.from(
  { length: 10 },
  (_, index) => `reviewer${String(index + 1)}@trycatchup.cloud`,
);
