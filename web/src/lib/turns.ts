/** Tells a slow answer apart from a current one: each turn taken ends the one before it. */
export function turns() {
  let latest = 0;
  return {
    take(): () => boolean {
      const mine = ++latest;
      return () => mine === latest;
    },
  };
}
