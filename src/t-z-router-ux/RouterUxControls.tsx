"use client";

import { useEffect, useState } from "react";
import { Link, useRouter, useSearchParams, useNavigationLoading } from "dinou";

export function RouterUxShellBar() {
  const isPending = useNavigationLoading();
  const router = useRouter();
  const [mountId, setMountId] = useState("init");

  useEffect(() => {
    setMountId(String(Math.floor(Math.random() * 1_000_000) + 1));
  }, []);

  useEffect(() => {
    (window as any).__Z7_ROUTER__ = {
      push: (href: string, opts?: any) => (router as any).push(href, opts),
      replace: (href: string, opts?: any) => (router as any).replace(href, opts),
      back: () => router.back(),
      forward: () => router.forward(),
      refresh: (opts?: any) => router.refresh(opts),
    };
  }, [router]);

  return (
    <header
      id="z7-layout-header"
      data-mount-id={mountId}
      style={{
        position: "sticky",
        top: 0,
        zIndex: 10,
        background: "#fff",
        borderBottom: "1px solid #cbd5e1",
        padding: "8px 12px",
        display: "flex",
        gap: "12px",
        flexWrap: "wrap",
      }}
    >
      <span id="z7-nav-loading" data-pending={isPending ? "true" : "false"}>
        {isPending ? "loading" : "idle"}
      </span>
      <Link id="z7-nav-tall-a" href="/t-z-router-ux/tall-a" prefetch={false}>
        Tall A
      </Link>
      <Link id="z7-nav-tall-b" href="/t-z-router-ux/tall-b" prefetch={false}>
        Tall B
      </Link>
      <Link
        id="z7-nav-tall-b-hash"
        href="/t-z-router-ux/tall-b#anchor-bottom"
        prefetch={false}
      >
        Tall B #anchor-bottom
      </Link>
      <Link
        id="z7-nav-slow-redirect"
        href="/t-z-router-ux/slow-redirect"
        prefetch={false}
      >
        Slow Redirect
      </Link>
      <Link
        id="z7-nav-fast-target"
        href="/t-z-router-ux/fast-target"
        prefetch={false}
      >
        Fast Target
      </Link>
      <Link id="z7-nav-flaky" href="/t-z-router-ux/flaky" prefetch={false}>
        Flaky Route
      </Link>
    </header>
  );
}

export function ScrollOptOutTabs() {
  const searchParams = useSearchParams();
  const router = useRouter();
  const activeTab = searchParams.get("tab") || "1";

  return (
    <div id="z7-tabs-bar" data-active-tab={activeTab}>
      <span id="z7-active-tab">{activeTab}</span>
      <Link
        id="z7-tab-link-noscroll"
        href="/t-z-router-ux/tall-a?tab=2"
        prefetch={false}
        scroll={false}
      >
        Tab 2 (Link scroll=false)
      </Link>
      <button
        id="z7-tab-push-noscroll"
        type="button"
        onClick={() =>
          router.push("/t-z-router-ux/tall-a?tab=3", { scroll: false })
        }
      >
        Tab 3 (push scroll=false)
      </button>
      <button
        id="z7-tab-replace-noscroll"
        type="button"
        onClick={() =>
          router.replace("/t-z-router-ux/tall-a?tab=4", {
            scroll: false,
          })
        }
      >
        Tab 4 (replace scroll=false)
      </button>
      <Link
        id="z7-tab-link-scroll-default"
        href="/t-z-router-ux/tall-a?tab=5"
        prefetch={false}
      >
        Tab 5 (default scroll=true)
      </Link>
    </div>
  );
}
