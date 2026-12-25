/** Shows each result as it comes, but none that was asked for before the one on show. A read that fails shows nothing. */
export function keepNewest<Result>(show: (result: Result | null) => void) {
  let asked = 0;
  let shown = 0;
  return (reading: Promise<Result | null>) => {
    asked += 1;
    const turn = asked;
    const finish = (result: Result | null) => {
      if (turn < shown) return;
      shown = turn;
      show(result);
    };
    return reading.then(finish, () => {
      finish(null);
    });
  };
}
