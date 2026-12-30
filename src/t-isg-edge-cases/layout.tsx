import type { ReactNode } from "react";

export default function IsgEdgeCasesRootLayout({
  children,
}: {
  children: ReactNode;
}) {
  return (
    <html lang="en">
      <head>
        <meta charSet="UTF-8" />
        <title>ISG Edge Cases E2E</title>
      </head>
      <body>{children}</body>
    </html>
  );
}
