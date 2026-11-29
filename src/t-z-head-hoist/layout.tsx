import type { ReactNode } from "react";
import { Link } from "dinou";

export default function Z15HeadHoistLayout({
  children,
}: {
  children: ReactNode;
}) {
  return (
    <html lang="en">
      <head>
        <meta charSet="utf-8" />
      </head>
      <body>
        <nav id="z15-nav">
          <Link id="z15-link-a" href="/t-z-head-hoist/a">
            Page A
          </Link>
          <Link id="z15-link-b" href="/t-z-head-hoist/b">
            Page B
          </Link>
          <Link id="z15-link-crash" href="/t-z-head-hoist/crash">
            Crash Route
          </Link>
        </nav>
        <div id="z15-content">{children}</div>
      </body>
    </html>
  );
}
