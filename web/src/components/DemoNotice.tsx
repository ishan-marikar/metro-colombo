import { useEffect, useRef, useState } from "react";
import { useLingui } from "@lingui/react/macro";
import { History } from "lucide-react";
import { acceptDemo, demoAccepted, demoReplayDay } from "../lib/demo";
import { Button } from "./ui/Button";

const session = () => {
  try {
    return window.sessionStorage;
  } catch {
    return undefined;
  }
};

export function DemoNotice() {
  const { i18n, t } = useLingui();
  const [accepted, setAccepted] = useState(() => demoAccepted(session()));
  const dialog = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    if (!accepted && !dialog.current?.open) dialog.current?.showModal();
  }, [accepted]);

  if (accepted) return null;

  const day = i18n.date(demoReplayDay(), {
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "Asia/Colombo",
  });
  const accept = () => {
    acceptDemo(session());
    dialog.current?.close();
    setAccepted(true);
  };

  return (
    <dialog
      ref={dialog}
      aria-labelledby="demo-notice-title"
      onCancel={(event) => event.preventDefault()}
      className="m-auto w-[min(28rem,calc(100vw-2rem))] rounded-2xl border-0 bg-card p-0 text-ink shadow-2xl backdrop:bg-ink/60 backdrop:backdrop-blur-sm"
    >
      <div className="flex items-center gap-3 bg-warning px-6 py-4 text-white">
        <History aria-hidden className="size-8 shrink-0" strokeWidth={1.75} />
        <h2 id="demo-notice-title" className="text-lg leading-snug font-bold">
          {t`This is a demo, not live buses`}
        </h2>
      </div>
      <div className="space-y-3 px-6 pt-5 pb-6 text-sm leading-relaxed">
        <p>
          {t`Everything on this site is a replay of real buses recorded on ${day}. The buses on the map are not where they are right now, and arrival times and crowding are from that day.`}
        </p>
        <p className="font-semibold">
          {t`For live information, use the official LMT GO app.`}
        </p>
        <Button variant="primary" block pill size="md" onClick={accept}>
          {t`I understand, show the replay`}
        </Button>
      </div>
    </dialog>
  );
}
