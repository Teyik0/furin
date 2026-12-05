import { defineRoute, notFound } from "@teyik0/furin";
import { t } from "elysia";
import { loadWeatherPage } from "../../../api/weather-page";
import { CityError, CityNotFound, CityPending } from "../../../components/city-boundaries";
import { WeatherPage } from "../../../components/weather-page";
import { cityNameFromSlug, POPULAR_CITIES } from "../../../lib/cities";

export const route = defineRoute("/weather/$city/")
  .config({
    mode: "isr",
    params: t.Object({ city: t.String({ minLength: 1 }) }),
    revalidate: 300,
  })
  .staticParams(() =>
    POPULAR_CITIES.filter(({ slug }) => slug !== "paris").map(({ slug }) => ({ city: slug }))
  )
  .loader(async ({ log, params, redirect }) => {
    if (params.city.toLocaleLowerCase("en") === "paris") {
      throw redirect("/");
    }
    const page = await loadWeatherPage(cityNameFromSlug(params.city), log);
    if (page.weather === null) {
      notFound({ message: `No forecast for "${page.city}".` });
    }
    return page;
  })
  .head(({ city }) => ({
    meta: [{ title: `Weather in ${city}` }],
  }))
  // Rendered inside the root layout, which stays on screen.
  .error(CityError)
  .notFound(CityNotFound)
  // Client navigations only: shown when Open-Meteo takes longer than 200 ms.
  .pending(CityPending, { ms: 200 })
  .page(({ city, error, params, weather }) => (
    <WeatherPage activeCitySlug={params.city} city={city} error={error} weather={weather} />
  ));
