import { Config } from "effect";

export const ApiConfig = Config.all({
  publicDataUrl: Config.String("PUBLIC_DATA_URL"),
  // Where search engines should find the site, whichever host is answering.
  siteUrl: Config.String("PUBLIC_SITE_URL").pipe(
    Config.withDefault("https://metro.manasa.ai"),
  ),
});
