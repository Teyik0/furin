import { defineRoute } from "@teyik0/furin";
import { t } from "elysia";
import { Card } from "./_card";

export const route = defineRoute("/personnes/[id]")
  .config({ params: t.Object({ id: t.String() }) })
  .page(() => <Card />);
