import { defineRoute } from "@teyik0/furin";
import { Hero } from "./_hero";

export const route = defineRoute("/about").page(() => <Hero />);
