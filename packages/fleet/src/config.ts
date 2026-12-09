import { Config } from "effect";

export const FleetConfig = Config.all({
  instance: Config.String("FLEET_INSTANCE").pipe(Config.withDefault("fleet")),
  alertWebhookUrl: Config.option(Config.Redacted("ALERT_WEBHOOK_URL")),
  fleetSecret: Config.option(Config.Redacted("FLEET_SECRET")),
});
