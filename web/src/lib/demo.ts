export const DEMO_HOST = "demo.metro.manasa.ai";

// Keep in step with REPLAY_DATE in the demo env of apps/cloudflare/wrangler.jsonc.
export const DEMO_REPLAY_DATE = "2026-10-15";

export const isDemoHost = (hostname: string) => hostname === DEMO_HOST;

export const demoReplayDay = () =>
  new Date(`${DEMO_REPLAY_DATE}T12:00:00+05:30`);

const ACCEPTED_KEY = "metro.demo-accepted";

// Session storage, so a fresh visit from a shared link always sees the notice.
export function demoAccepted(storage: Pick<Storage, "getItem"> | undefined) {
  try {
    return storage?.getItem(ACCEPTED_KEY) === "1";
  } catch {
    return false;
  }
}

export function acceptDemo(storage: Pick<Storage, "setItem"> | undefined) {
  try {
    storage?.setItem(ACCEPTED_KEY, "1");
  } catch {
    // Storage may be unavailable; the notice just shows again next load.
  }
}
