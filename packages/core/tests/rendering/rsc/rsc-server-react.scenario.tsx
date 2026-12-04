import { createElement, use, useId } from "react";
import { getRscSourceState } from "../../../src/rsc/shared.tsx";
import { cache, renderServerComponent } from "../../../src/rsc.tsx";

let fetches = 0;
const getUser = cache((id: string) => {
  fetches += 1;
  return { id };
});

async function CachedUser() {
  const first = await getUser("1");
  const second = await getUser("1");
  return createElement("p", null, `same:${first === second}`);
}

function UsesUse() {
  return createElement("p", null, use(Promise.resolve("used")));
}

function UsesId() {
  return createElement("p", null, `id:${useId().length > 0}`);
}

const source = await renderServerComponent(
  createElement(
    "div",
    null,
    createElement(CachedUser),
    createElement(UsesUse),
    createElement(UsesId)
  )
);
const flight = new TextDecoder().decode(getRscSourceState(source)?.bytes);

console.log(
  JSON.stringify({
    cached: flight.includes("same:true"),
    fetches,
    id: flight.includes("id:true"),
    used: flight.includes('"used"'),
  })
);
