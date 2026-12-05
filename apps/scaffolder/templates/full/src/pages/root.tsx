import {
  defineRootRoute,
  type ErrorProps,
  HeadContent,
  type NotFoundProps,
  Scripts,
} from "@teyik0/furin";
import { Link } from "@teyik0/furin/link";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import "./globals.css";

function AppError({ error, reset }: ErrorProps) {
  return (
    <Card className="w-full" role="alert">
      <CardHeader>
        <CardTitle>Something went wrong</CardTitle>
        <CardDescription>{error.message}</CardDescription>
      </CardHeader>
      <CardContent className="flex items-center justify-between gap-4">
        <p className="font-mono text-muted-foreground text-sm">Error ID: {error.digest}</p>
        <Button onClick={reset}>Try again</Button>
      </CardContent>
    </Card>
  );
}

function AppNotFound({ error }: NotFoundProps) {
  return (
    <Card className="w-full">
      <CardHeader>
        <CardTitle>Page not found</CardTitle>
        <CardDescription>
          {error.message || "The page you are looking for does not exist."}
        </CardDescription>
      </CardHeader>
      <CardContent>
        <Button asChild variant="outline">
          <Link to="/">Back to home</Link>
        </Button>
      </CardContent>
    </Card>
  );
}

export const route = defineRootRoute()
  .config({ mode: "ssr" })
  .error(AppError)
  .notFound(AppNotFound)
  .layout(({ children }) => (
    <html lang="en">
      <head>
        <HeadContent />
      </head>
      <body>
        <main className="mx-auto flex min-h-screen max-w-5xl items-center px-6 py-16">
          {children}
        </main>
        <Scripts />
      </body>
    </html>
  ));
