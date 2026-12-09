import { useLingui } from "@lingui/react/macro";
import { Frown } from "lucide-react";

export function OutageBanner() {
  const { t } = useLingui();
  return (
    <div
      role="alert"
      className="border-b-2 border-danger bg-danger px-4 py-3.5 text-white"
    >
      <div className="mx-auto flex max-w-3xl items-start gap-3">
        <Frown aria-hidden className="size-9 shrink-0" strokeWidth={1.75} />
        <div className="space-y-1 text-sm leading-snug">
          <p className="text-base font-semibold">
            {t`Sorry, live buses are down right now`}
          </p>
          <p>
            {t`Metro's access to live data has been restricted, so live buses, timetables and trip planning aren't working. I know many of you rely on Metro every day, and I'm doing everything I can to bring it back.`}
          </p>
          <p className="font-medium">
            {t`I'm truly sorry for the trouble, and thank you for sticking with us. — Ishan`}
          </p>
        </div>
      </div>
    </div>
  );
}
