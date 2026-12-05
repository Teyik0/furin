import { expect, test } from "bun:test";
import app, { siteUrl } from "../src/server.ts";

const LOC_RE = /<loc>([^<]+)<\/loc>/g;

test("sitemap.xml lists the home page and every prerendered city page", async () => {
  const response = await app.handle(new Request("http://localhost/sitemap.xml"));
  const xml = await response.text();
  const locations = [...xml.matchAll(LOC_RE)].map(([, loc]) => loc);

  expect(response.headers.get("content-type")).toBe("application/xml; charset=utf-8");
  expect(locations.toSorted()).toEqual([
    `${siteUrl}/`,
    `${siteUrl}/weather/dubai`,
    `${siteUrl}/weather/london`,
    `${siteUrl}/weather/new-york`,
    `${siteUrl}/weather/sydney`,
    `${siteUrl}/weather/tokyo`,
  ]);
});

test("robots.txt points crawlers at the sitemap", async () => {
  const response = await app.handle(new Request("http://localhost/robots.txt"));

  expect(await response.text()).toBe(`User-agent: *\nAllow: /\nSitemap: ${siteUrl}/sitemap.xml\n`);
});
