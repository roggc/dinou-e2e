import type { ReactNode } from "react";

export default function LayoutStaticPathsRootLayout({
  children,
}: {
  children: ReactNode;
}) {
  return (
    <html lang="en">
      <head>
        <meta charSet="UTF-8" />
        <title>Layout Static Paths E2E</title>
      </head>
      <body>{children}</body>
    </html>
  );
}
