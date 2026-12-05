import { expect, test } from "bun:test";
import { join } from "node:path";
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

test("a SITE_URL with a trailing slash still gives single-slash URLs", async () => {
  const child = Bun.spawn(
    [
      process.execPath,
      "-e",
      `const { default: app } = await import(${JSON.stringify(join(import.meta.dir, "../src/server.ts"))});
      const response = await app.handle(new Request("http://localhost/robots.txt"));
      process.stdout.write(await response.text());`,
    ],
    {
      cwd: join(import.meta.dir, ".."),
      env: { ...process.env, SITE_URL: "https://weather.example/" },
      stderr: "pipe",
      stdout: "pipe",
    }
  );
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);

  expect(exitCode, stderr).toBe(0);
  expect(stdout).toContain("Sitemap: https://weather.example/sitemap.xml\n");
});
