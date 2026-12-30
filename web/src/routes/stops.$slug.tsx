import { createFileRoute } from "@tanstack/react-router";
import { StopDetail } from "../StopPages";

export const Route = createFileRoute("/stops/$slug")({
  component: function StopPage() {
    return <StopDetail slug={Route.useParams().slug} />;
  },
});
