import { defineRoute } from "@teyik0/furin";

const ID = "/legacy";
export const route = defineRoute(ID).page(() => <p>Legacy</p>);
