import { expect, test } from "bun:test";
import { renderToReadableStream } from "react-dom/server";
import { DocumentProvider, HeadContent } from "../../../src/client/document.tsx";

const STYLE_BREAKOUT_RE = /<\/style><img/i;
const STYLE_CLOSE_RE = /<\/style/gi;

test("inline head scripts cannot close their script element and inject HTML", async () => {
  const stream = await renderToReadableStream(
    <DocumentProvider
      value={{
        assets: {
          buildId: undefined,
          entryModule: undefined,
          faviconHref: undefined,
          frameworkModules: [],
          staticMode: false,
          stylesheets: [],
        },
        dataJson: undefined,
        head: {
          scripts: [
            {
              children:
                'if (1 < 2 && 3 > 2) window.message = "</script><img src=x onerror=alert(1)>";',
            },
          ],
        },
        syncJson: undefined,
      }}
    >
      <html lang="en">
        <head>
          <HeadContent />
        </head>
        <body />
      </html>
    </DocumentProvider>
  );
  const html = await new Response(stream).text();
  expect(html).not.toContain("</script><img");
  expect(html.match(/<\/script>/g)).toHaveLength(1);
  expect(html).toContain("window.message");
  expect(html).toContain("if (1 < 2 && 3 > 2)");
});

test("inline head styles cannot close their style element and inject HTML", async () => {
  const stream = await renderToReadableStream(
    <DocumentProvider
      value={{
        assets: {
          buildId: undefined,
          entryModule: undefined,
          faviconHref: undefined,
          frameworkModules: [],
          staticMode: false,
          stylesheets: [],
        },
        dataJson: undefined,
        head: {
          styles: [
            { children: ".hero > p { background: red}</STYLE><img src=x onerror=alert(1)>; }" },
          ],
        },
        syncJson: undefined,
      }}
    >
      <html lang="en">
        <head>
          <HeadContent />
        </head>
        <body />
      </html>
    </DocumentProvider>
  );
  const html = await new Response(stream).text();
  expect(html).not.toMatch(STYLE_BREAKOUT_RE);
  expect(html.match(STYLE_CLOSE_RE)).toHaveLength(1);
  expect(html).toContain(".hero > p { background: red}");
});
