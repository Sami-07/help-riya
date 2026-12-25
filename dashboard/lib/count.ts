export const count = (number: number, thing: string) =>
  `${number.toLocaleString("en-IN")} ${thing}${number === 1 ? "" : "s"}`;
