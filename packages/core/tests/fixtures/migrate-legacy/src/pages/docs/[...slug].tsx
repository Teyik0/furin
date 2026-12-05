import { defineRoute } from "@teyik0/furin";
import { t } from "elysia";

export const route = defineRoute("/docs/[...slug]")
  .config({ params: t.Object({ "*": t.String() }) })
  .page(({ params }) => <p>{params["*"]}</p>);
