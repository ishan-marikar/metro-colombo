import { createFileRoute } from "@tanstack/react-router";
import { RouteDetail } from "../RoutePages";

export const Route = createFileRoute("/routes/$code")({
  component: function RoutePage() {
    return <RouteDetail code={Route.useParams().code} />;
  },
});
