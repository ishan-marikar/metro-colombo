import { createFileRoute } from "@tanstack/react-router";
import { StopsIndex } from "../StopPages";

export const Route = createFileRoute("/stops/")({
  component: StopsIndex,
});
