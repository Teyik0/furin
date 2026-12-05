import { furin, knownPagePaths } from "@teyik0/furin";
import { Elysia } from "elysia";
import { initLogger } from "evlog";

initLogger({ env: { service: "weather" } });

export const port = Number(process.env.PORT ?? 3001);
/** The canonical origin: never the request's Host, which the client controls. */
export const siteUrl = new URL(process.env.SITE_URL ?? `http://localhost:${port}`).origin;
// The search page only redirects to a city page: nothing to index.
const UNLISTED_PATHS = new Set(["/weather/search"]);

const app = new Elysia()
  .use(await furin({ style: "nextjs" }))
  .get("/sitemap.xml", async () => {
    const urls = (await knownPagePaths())
      .filter(({ path }) => !UNLISTED_PATHS.has(path))
      .map(({ path }) => `<url><loc>${siteUrl}${path}</loc></url>`);
    return new Response(
      `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls.join("")}</urlset>\n`,
      { headers: { "content-type": "application/xml; charset=utf-8" } }
    );
  })
  .get("/robots.txt", () => `User-agent: *\nAllow: /\nSitemap: ${siteUrl}/sitemap.xml\n`);

if (import.meta.main) {
  app.listen(port);
  console.log(`Weather app running at http://localhost:${app.server?.port}`);
}

export default app;
