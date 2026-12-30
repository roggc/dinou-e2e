import type { ReactNode } from "react";

export default function UnloadGuardLayout({
  children,
}: {
  children: ReactNode;
}) {
  return (
    <html lang="en">
      <head>
        <meta charSet="UTF-8" />
        <title>Unload Guard E2E</title>
      </head>
      <body>{children}</body>
    </html>
  );
}
