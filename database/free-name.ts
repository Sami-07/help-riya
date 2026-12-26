/** The first of the names, counted from 1, that none of the taken ones is. */
export function firstFreeName(
  taken: string[],
  nameOf: (number: number) => string,
) {
  const inSmallLetters = taken.map((name) => name.trim().toLowerCase());
  let number = 1;
  while (inSmallLetters.includes(nameOf(number).toLowerCase())) number += 1;
  return nameOf(number);
}

/** The name itself, or with the first number from 2 that makes it free. */
export const numberedName = (taken: string[], name: string) =>
  firstFreeName(taken, (number) =>
    number === 1 ? name : `${name} ${String(number)}`,
  );
