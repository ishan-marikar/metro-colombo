import { Star } from "lucide-react";
import { useLingui } from "@lingui/react/macro";
import { Button } from "./ui/Button";
import { IconButton } from "./ui/IconButton";

export function StarButton({
  name,
  starred,
  labelled = false,
  onToggle,
}: {
  name: string;
  starred: boolean;
  labelled?: boolean;
  onToggle: () => void;
}) {
  const { t } = useLingui();
  const label = starred
    ? t`Remove ${name} from starred places`
    : t`Star ${name}`;
  const icon = (
    <Star
      size={18}
      className={starred ? "fill-stripe" : ""}
      aria-hidden="true"
    />
  );
  return labelled ? (
    <Button
      variant="quiet"
      className="mr-4 px-0"
      aria-label={label}
      onClick={onToggle}
    >
      {icon}
      {starred ? t`Starred` : t`Star`}
    </Button>
  ) : (
    <IconButton variant="plain" label={label} onClick={onToggle}>
      {icon}
    </IconButton>
  );
}
