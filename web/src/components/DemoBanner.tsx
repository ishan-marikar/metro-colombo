import { useState } from "react";
import { useLingui } from "@lingui/react/macro";
import { History } from "lucide-react";
import { demoReplayDay } from "../lib/demo";

export function DemoBanner() {
  const { i18n, t } = useLingui();
  const [open, setOpen] = useState(false);
  const day = i18n.date(demoReplayDay(), {
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "Asia/Colombo",
  });
  const shortDay = i18n.date(demoReplayDay(), {
    weekday: "short",
    day: "numeric",
    month: "short",
    timeZone: "Asia/Colombo",
  });
  const details = (
    <>
      <p>
        {t`This demo replays real bus movements recorded on ${day}, matched to the current time of day and repeating every 24 hours. Bus positions, arrival times and crowding are from that day, not now, so please don't use them to catch a bus.`}
      </p>
      <p className="font-medium">
        {t`For live information, use the official LMT GO app.`}
      </p>
    </>
  );
  return (
    <div role="status" className="bg-warning text-white">
      <div className="mx-auto flex max-w-3xl items-start gap-3 px-4 py-3.5 max-md:hidden">
        <History aria-hidden className="size-9 shrink-0" strokeWidth={1.75} />
        <div className="space-y-1 text-sm leading-snug">
          <p className="text-base font-semibold">
            {t`You're watching a replay, not live buses`}
          </p>
          {details}
        </div>
      </div>
      <div className="px-4 py-2 text-sm leading-snug md:hidden">
        <div className="flex items-center gap-2">
          <History aria-hidden className="size-5 shrink-0" />
          <p className="min-w-0 flex-1 truncate font-semibold">
            {t`Replay of ${shortDay}, not live`}
          </p>
          <button
            type="button"
            className="shrink-0 rounded-full px-2 py-0.5 font-semibold underline underline-offset-2"
            aria-expanded={open}
            onClick={() => setOpen((value) => !value)}
          >
            {open ? t`Hide` : t`Details`}
          </button>
        </div>
        {open && <div className="space-y-1 pt-1 pb-1">{details}</div>}
      </div>
    </div>
  );
}
