import { defineRoute } from "@teyik0/furin";
import { t } from "elysia";
import { Card } from "../_card";
import { route as person } from "../[id]";

export const route = defineRoute("/personnes/[id]/edit")
  .config({ params: t.Object({ id: t.String() }) })
  .page(() => <Card key={String(person)} />);
