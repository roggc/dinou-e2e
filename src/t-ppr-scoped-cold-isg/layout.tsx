import { Suspense, type ReactNode } from "react";
import { getContext } from "dinou";

async function PsciRootHeaderHole() {
  await new Promise((r) => setTimeout(r, 8));
  const ctx = getContext();
  const user = ctx?.req?.cookies?.psci_user || "anon";
  return <span data-testid="psci-root-hdr-val">{`ROOT_HDR:${user}`}</span>;
}

async function PsciRootFooterHole() {
  await new Promise((r) => setTimeout(r, 8));
  const ctx = getContext();
  const user = ctx?.req?.cookies?.psci_user || "anon";
  return <span data-testid="psci-root-ftr-val">{`ROOT_FTR:${user}`}</span>;
}

export default function PsciRootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <head>
        <meta charSet="UTF-8" />
        <title>PPR Scoped Holes + Cold ISG E2E</title>
      </head>
      <body>
        <header id="psci-root-hdr">
          <Suspense fallback={<span data-testid="psci-fb-root-hdr">FB_ROOT_HDR</span>}>
            <PsciRootHeaderHole />
          </Suspense>
        </header>
        <main id="psci-root-main">{children}</main>
        <footer id="psci-root-ftr">
          <Suspense fallback={<span data-testid="psci-fb-root-ftr">FB_ROOT_FTR</span>}>
            <PsciRootFooterHole />
          </Suspense>
        </footer>
      </body>
    </html>
  );
}
