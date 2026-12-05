import { defineRoute } from "@teyik0/furin";
import { DocContent } from "@/components/doc-content";
import { DocPage } from "@/components/doc-page";
import { renderDocContent } from "@/lib/doc-content";
import { DOCS_BY_PATH } from "@/lib/docs";
import { getDocSourceText } from "@/lib/docs-server";

export const route = defineRoute("/docs/testing")
  .config({ mode: "ssg" })
  .loader(async () => {
    const { default: Testing } = await import("@/content/docs/testing.mdx");
    const doc = DOCS_BY_PATH["/docs/testing"];
    return {
      content: await renderDocContent(Testing),
      markdownSource: getDocSourceText(doc.sourcePath),
    };
  })
  .head(() => ({
    links: [
      {
        rel: "describedby",
        type: "text/markdown",
        href: "https://teyik0.github.io/furin/docs/llms.txt",
      },
      {
        rel: "alternate",
        type: "text/markdown",
        href: "https://teyik0.github.io/furin/docs/testing.md",
      },
    ],
    meta: [{ title: "Testing — Furin" }],
  }))
  .page(({ content, markdownSource }) => (
    <DocPage doc={DOCS_BY_PATH["/docs/testing"]} markdownSource={markdownSource}>
      <DocContent src={content} />
    </DocPage>
  ));
