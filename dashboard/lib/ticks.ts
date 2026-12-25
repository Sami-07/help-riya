/**
 * The events the owner ticked in the list, as they were then. A tick stays when newer events push its event off the
 * screen. After "Select all" these are the ones she unticked again.
 */
export type Ticks<Row extends { id: string }> = { isAll: boolean; rows: Row[] };

export const isTicked = <Row extends { id: string }>(
  { isAll, rows }: Ticks<Row>,
  id: string,
) => rows.some((row) => row.id === id) !== isAll;

export const numberTicked = <Row extends { id: string }>(
  { isAll, rows }: Ticks<Row>,
  total: number,
) => (isAll ? Math.max(0, total - rows.length) : rows.length);

export const setTick = <Row extends { id: string }>(
  { isAll, rows }: Ticks<Row>,
  row: Row,
  isOn: boolean,
): Ticks<Row> => {
  const others = rows.filter(({ id }) => id !== row.id);
  return { isAll, rows: isOn === isAll ? others : [...others, row] };
};

/** How many of the ticked events have a delivery that counts. `inAll` is how many of all that match have one. */
export const numberThat = <Row extends { id: string }>(
  { isAll, rows }: Ticks<Row>,
  counts: (row: Row) => boolean,
  inAll: number,
) => {
  const number = rows.filter(counts).length;
  return isAll ? Math.max(0, inAll - number) : number;
};
