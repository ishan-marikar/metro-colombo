import { createFileRoute } from "@tanstack/react-router";
import { RoutesIndex } from "../RoutePages";

export const Route = createFileRoute("/routes/")({
  component: RoutesIndex,
});
