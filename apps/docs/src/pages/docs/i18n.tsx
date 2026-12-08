import { defineRoute } from "@teyik0/furin";
import { DocContent } from "@/components/doc-content";
import { DocPage } from "@/components/doc-page";
import { renderDocContent } from "@/lib/doc-content";
import { DOCS_BY_PATH } from "@/lib/docs";
import { getDocSourceText } from "@/lib/docs-server";

export const route = defineRoute("/docs/i18n")
  .config({ mode: "ssg" })
  .loader(async () => {
    const { default: I18n } = await import("@/content/docs/i18n.mdx");
    const doc = DOCS_BY_PATH["/docs/i18n"];
    return {
      content: await renderDocContent(I18n),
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
        href: "https://teyik0.github.io/furin/docs/i18n.md",
      },
    ],
    meta: [{ title: "Internationalization — Furin" }],
  }))
  .page(({ content, markdownSource }) => (
    <DocPage doc={DOCS_BY_PATH["/docs/i18n"]} markdownSource={markdownSource}>
      <DocContent src={content} />
    </DocPage>
  ));
